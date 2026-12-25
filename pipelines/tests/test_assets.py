from datetime import UTC, datetime

import dagster as dg
import pytest

from stp_pipelines import assets
from stp_pipelines.assets import (
    archive_days,
    bar_quality,
    daily_bars,
    every_symbol_refreshed,
    fetch_window,
    parquet_archive,
)
from stp_pipelines.client import ATTEMPTS
from tests.conftest import FakeBackend

SYMBOLS = "/api/data/symbols"
FETCH = "/api/data/fetch"
QUALITY = "/api/data/quality"
ARCHIVE = "/api/ops/archive"
# A Tuesday evening in New York, already Wednesday in UTC.
TUESDAY_EVENING = datetime(2026, 12, 23, 1, 30, tzinfo=UTC)


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(assets, "now", lambda: TUESDAY_EVENING)


def symbol(name, end="2026-12-21T00:00:00.000Z", bar_size="1d"):
    return {"symbol": name, "bar_size": bar_size, "start": end, "end": end, "bar_count": 1}


def serve_market_data(backend: FakeBackend, symbols, *, broken=(), issues=()):
    backend.routes[f"GET {SYMBOLS}"] = lambda _: (200, {"symbols": symbols})
    backend.routes[f"POST {FETCH}"] = lambda body: (
        (502, {"error": f"Market data provider request failed for {body['symbol']}"})
        if body["symbol"] in broken
        else (200, {"symbol": body["symbol"], "storedBars": 6})
    )
    backend.routes[f"GET {QUALITY}"] = lambda _: (
        200,
        {"symbols": [s["symbol"] for s in symbols], "issues": list(issues)},
    )


def refresh(stp, **options):
    return dg.materialize(
        [daily_bars, every_symbol_refreshed, bar_quality],
        resources={"stp": stp},
        instance=dg.DagsterInstance.ephemeral(),
        **options,
    )


def checks(result):
    return {e.check_name: e for e in result.get_asset_check_evaluations()}


def bars_metadata(result):
    return result.asset_materializations_for_node("daily_bars")[0].metadata


def test_refreshes_each_symbol_that_has_daily_bars_once(backend, stp):
    serve_market_data(backend, [symbol("AAPL"), symbol("AAPL", bar_size="5m"), symbol("MSFT")])
    result = refresh(stp)
    assert result.success
    assert bars_metadata(result)["symbols_refreshed"].value == 2
    assert bars_metadata(result)["bars_stored"].value == 12
    assert sorted(backend.calls(FETCH), key=lambda b: b["symbol"]) == [
        {"symbol": s, "period1": "2026-12-14", "period2": "2026-12-23", "interval": "1d"}
        for s in ("AAPL", "MSFT")
    ]
    assert all(check.passed for check in checks(result).values())


def test_one_bad_symbol_keeps_the_others_and_turns_the_run_red(backend, stp):
    serve_market_data(backend, [symbol(s) for s in ("AAPL", "GONE", "MSFT")], broken={"GONE"})
    result = refresh(stp, raise_on_error=False)
    assert not result.success
    assert bars_metadata(result)["symbols_refreshed"].value == 2
    assert "failed for GONE" in bars_metadata(result)["failed_symbols"].value["GONE"]
    assert not checks(result)["every_symbol_refreshed"].passed
    assert checks(result)["every_symbol_refreshed"].description == "Not refreshed: GONE"
    # The quality of what is stored is still reported.
    assert "bar_quality" in checks(result)
    fetched = [body["symbol"] for body in backend.calls(FETCH)]
    assert {s: fetched.count(s) for s in set(fetched)} == {"AAPL": 1, "MSFT": 1, "GONE": ATTEMPTS}


def test_nothing_is_recorded_when_every_symbol_fails(backend, stp):
    serve_market_data(backend, [symbol("AAPL"), symbol("MSFT")], broken={"AAPL", "MSFT"})
    result = refresh(stp, raise_on_error=False)
    assert not result.success
    assert not result.asset_materializations_for_node("daily_bars")


def test_a_wrong_key_fails_the_run_on_the_first_request(backend):
    wrong = assets.StpApi(url=backend.url, api_key="a-wrong-key")
    result = refresh(wrong, raise_on_error=False)
    assert not result.success
    assert len(backend.requests) == 1


def test_a_key_that_stops_working_half_way_fails_the_run(backend, stp):
    serve_market_data(backend, [symbol(f"S{n}") for n in range(20)])
    backend.routes[f"POST {FETCH}"] = lambda _: (403, {"error": "Invalid API key."})
    result = refresh(stp, raise_on_error=False)
    assert not result.success
    assert len(backend.calls(FETCH)) < 20


def test_an_empty_backend_is_not_a_failure(backend, stp):
    serve_market_data(backend, [])
    assert refresh(stp).success


@pytest.mark.parametrize(
    ("latest", "at", "window"),
    [
        # Before the day's bar is final, only the day before is asked for.
        ("2026-12-21", datetime(2026, 12, 22, 23, 29, tzinfo=UTC), ("2026-12-14", "2026-12-22")),
        ("2026-12-21", datetime(2026, 12, 22, 23, 30, tzinfo=UTC), ("2026-12-14", "2026-12-23")),
        # In summer 18:30 in New York is an hour earlier in UTC.
        ("2026-07-20", datetime(2026, 7, 21, 22, 29, tzinfo=UTC), ("2026-07-13", "2026-07-21")),
        ("2026-07-20", datetime(2026, 7, 21, 22, 30, tzinfo=UTC), ("2026-07-13", "2026-07-22")),
        # A symbol left alone for months is caught up without a hole.
        ("2026-03-02", TUESDAY_EVENING, ("2026-02-23", "2026-12-23")),
        # A bar from today, stored during the session, is replaced by the final one.
        ("2026-12-22", TUESDAY_EVENING, ("2026-12-15", "2026-12-23")),
    ],
)
def test_fetch_window(latest, at, window):
    assert fetch_window(f"{latest}T00:00:00.000Z", at) == window


def issue(check, date, severity="medium"):
    return {
        "symbol": "AAPL",
        "check": check,
        "severity": severity,
        "date": date,
        "message": f"{check} on {date}",
    }


def test_quality_warns_about_recent_issues_and_only_lists_old_ones(backend, stp):
    old = issue("SPIKE", "2020-03-16")
    found = [old, issue("GAP", "2026-12-18", "high"), issue("STALE", "2025-01-02")]
    serve_market_data(backend, [symbol("AAPL")], issues=found)
    result = bar_quality(stp)
    assert not result.passed
    assert result.severity is dg.AssetCheckSeverity.WARN
    assert result.metadata["recent_by_check"].value == {"GAP": 1, "STALE": 1}
    assert result.metadata["older_issues"].value == 1
    assert [r.data["check"] for r in result.metadata["issues"].records] == ["GAP", "STALE", "SPIKE"]

    serve_market_data(backend, [symbol("AAPL")], issues=[old])
    assert bar_quality(stp).passed


def test_quality_issues_do_not_fail_the_run(backend, stp):
    serve_market_data(backend, [symbol("AAPL")], issues=[issue("GAP", "2026-12-18")])
    result = refresh(stp)
    assert result.success
    assert not checks(result)["bar_quality"].passed


def serve_archive(backend: FakeBackend):
    backend.routes[f"POST {ARCHIVE}"] = lambda body: (
        200,
        {
            **body,
            "files": [
                {"dataset": d, "day": body["from"], "rows": n, "file": f"{d}/data.parquet"}
                for d, n in (("executions", 2), ("journal_lines", 8))
            ],
        },
    )


def test_archives_the_day_of_the_partition(backend, stp):
    serve_archive(backend)
    result = dg.materialize([parquet_archive], resources={"stp": stp}, partition_key="2026-12-22")
    assert backend.calls(ARCHIVE) == [{"from": "2026-12-22", "to": "2026-12-22"}]
    metadata = result.asset_materializations_for_node("parquet_archive")[0].metadata
    assert metadata["rows"].value == 10
    assert metadata["rows_by_dataset"].value == {"executions": 2, "journal_lines": 8}


def test_archives_a_range_of_days_in_one_request(backend, stp):
    serve_archive(backend)
    result = dg.materialize(
        [parquet_archive],
        resources={"stp": stp},
        tags={
            "dagster/asset_partition_range_start": "2026-10-30",
            "dagster/asset_partition_range_end": "2026-11-03",
        },
    )
    assert result.success
    assert backend.calls(ARCHIVE) == [{"from": "2026-10-30", "to": "2026-11-03"}]
    # The fake has rows for the first day only; the other days must not claim them.
    recorded = {
        event.partition: event.metadata["rows"].value
        for event in result.asset_materializations_for_node("parquet_archive")
    }
    assert recorded == {
        "2026-10-30": 10,
        "2026-10-31": 0,
        "2026-11-01": 0,
        "2026-11-02": 0,
        "2026-11-03": 0,
    }


def test_a_failed_archive_fails_the_run(backend, stp):
    backend.routes[f"POST {ARCHIVE}"] = lambda _: (
        503,
        {"error": "The archive needs Postgres", "kind": "unavailable"},
    )
    result = dg.materialize(
        [parquet_archive],
        resources={"stp": stp},
        partition_key="2026-12-22",
        raise_on_error=False,
    )
    assert not result.success


def test_a_day_can_be_archived_only_once_it_is_over():
    before = datetime(2026, 12, 22, 23, 59, tzinfo=UTC)
    after = datetime(2026, 12, 23, 0, 0, tzinfo=UTC)
    assert archive_days.get_partition_keys(before)[-1] == "2026-12-21"
    assert archive_days.get_partition_keys(after)[-1] == "2026-12-22"
    assert {"2026-12-19", "2026-12-20"} <= set(archive_days.get_partition_keys(after)), "weekends"
