from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import dagster as dg

from stp_pipelines.client import ApiError, StpClient

NEW_YORK = ZoneInfo("America/New_York")
# When the provider has the day's bar: 90 minutes after the 17:00 futures close, as in the backend.
BARS_READY = time(18, 30)
OVERLAP = timedelta(days=7)
DOWNLOADS_AT_ONCE = 4
# The backend refuses a longer archive range.
MAX_ARCHIVE_DAYS = 31
RECENT = timedelta(days=30)
MAX_ROWS_SHOWN = 100


class StpApi(dg.ConfigurableResource):
    """Where the backend is and the key it expects."""

    url: str
    api_key: str

    def client(self) -> StpClient:
        return StpClient(self.url, self.api_key)


def now() -> datetime:
    return datetime.now(UTC)


def last_finished_day(at: datetime) -> date:
    """The latest New York date whose daily bar is final."""
    local = at.astimezone(NEW_YORK)
    return local.date() if local.time() >= BARS_READY else local.date() - timedelta(days=1)


def fetch_window(latest_bar: str, at: datetime) -> tuple[str, str]:
    """From a week before the latest bar, so corrections and missed days are picked up."""
    day = last_finished_day(at)
    latest = datetime.fromisoformat(latest_bar).date()
    # The provider leaves the end date out, so it is the day after the last one wanted.
    return (min(latest, day) - OVERLAP).isoformat(), (day + timedelta(days=1)).isoformat()


@dg.asset(group_name="market_data", kinds={"duckdb"})
def daily_bars(context: dg.AssetExecutionContext, stp: StpApi) -> dg.MaterializeResult:
    """Daily bars of every symbol that has some, brought up to the last finished session.

    A symbol that fails does not stop the others. `every_symbol_refreshed` then fails the run.
    """
    at = now()
    stored: dict[str, int] = {}
    failed: dict[str, str] = {}
    with stp.client() as client:
        symbols = client.daily_symbols()

        def refresh(symbol: str) -> int:
            return client.fetch_daily_bars(symbol, *fetch_window(symbols[symbol], at))

        with ThreadPoolExecutor(DOWNLOADS_AT_ONCE) as pool:
            downloads = {symbol: pool.submit(refresh, symbol) for symbol in sorted(symbols)}
            for symbol, download in downloads.items():
                try:
                    stored[symbol] = download.result()
                except ApiError as err:
                    if err.is_auth_failure:
                        pool.shutdown(cancel_futures=True)
                        raise
                    context.log.error(f"{symbol} was not refreshed: {err}")
                    failed[symbol] = str(err)
    if failed and not stored:
        raise dg.Failure(
            f"None of the {len(failed)} symbols could be refreshed: {next(iter(failed.values()))}",
            metadata={"failed_symbols": failed},
        )
    if not symbols:
        context.log.warning("The backend has no daily bars yet, so there was nothing to refresh")
    return dg.MaterializeResult(
        metadata={
            "symbols_refreshed": len(stored),
            "bars_stored": sum(stored.values()),
            "failed_symbols": failed,
        }
    )


@dg.asset_check(asset=daily_bars, blocking=True)
def every_symbol_refreshed(context: dg.AssetCheckExecutionContext) -> dg.AssetCheckResult:
    """Blocking, so a symbol that could not be refreshed turns the run red."""
    event = context.instance.get_latest_materialization_event(daily_bars.key)
    if event is None or event.asset_materialization is None:
        return dg.AssetCheckResult(passed=False, description="The bars were never refreshed")
    failed = event.asset_materialization.metadata["failed_symbols"].value
    return dg.AssetCheckResult(
        passed=not failed,
        description=f"Not refreshed: {', '.join(failed)}" if failed else "All refreshed",
        metadata={"failed_symbols": failed},
    )


@dg.asset_check(asset=daily_bars)
def bar_quality(stp: StpApi) -> dg.AssetCheckResult:
    """Gaps, spikes, impossible prices and stale series, as the backend finds them.

    Warns about issues of the last 30 days. Older ones are listed but do not warn: a real crash
    years ago would otherwise keep this check yellow for good.
    """
    with stp.client() as client:
        report = client.quality()
    since = (now() - RECENT).date().isoformat()
    # A stale series is dated by its last bar, however long ago that was.
    issues = sorted(report["issues"], key=lambda i: i["date"], reverse=True)
    recent = [i for i in issues if i["check"] == "STALE" or i["date"] >= since]
    columns = ("symbol", "check", "severity", "date", "message")
    shown = [*recent, *(i for i in issues if i not in recent)][:MAX_ROWS_SHOWN]
    return dg.AssetCheckResult(
        passed=not recent,
        severity=dg.AssetCheckSeverity.WARN,
        description=f"{len(recent)} recent and {len(issues) - len(recent)} older issues",
        metadata={
            "symbols_checked": len(report["symbols"]),
            "recent_issues": len(recent),
            "older_issues": len(issues) - len(recent),
            "recent_by_check": dict(Counter(i["check"] for i in recent)),
            "issues": dg.MetadataValue.table(
                [dg.TableRecord({c: str(i[c]) for c in columns}) for i in shown],
                schema=dg.TableSchema([dg.TableColumn(c) for c in columns]),
            ),
        },
    )


# UTC days, because that is how the backend divides the files. A day can be chosen once it is over.
archive_days = dg.DailyPartitionsDefinition(start_date="2026-07-21", timezone="UTC")


@dg.asset(
    group_name="archive",
    kinds={"postgres", "parquet"},
    partitions_def=archive_days,
    backfill_policy=dg.BackfillPolicy.multi_run(MAX_ARCHIVE_DAYS),
    pool="stp_archive",
)
def parquet_archive(context: dg.AssetExecutionContext, stp: StpApi) -> None:
    """Order events, executions and journal lines of a UTC day, as Parquet files on the backend.

    Running a day again replaces its files. A day without rows has none.
    """
    days = context.partition_key_range
    with stp.client() as client:
        files = client.archive(days.start, days.end)
    for day in context.partition_keys:
        written = [file for file in files if file["day"] == day]
        context.add_asset_metadata(
            {
                "rows": sum(file["rows"] for file in written),
                "rows_by_dataset": {file["dataset"]: file["rows"] for file in written},
                "files": [file["file"] for file in written],
            },
            partition_key=day,
        )
    context.log.info(f"{days.start} to {days.end}: {len(files)} files")
