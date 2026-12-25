from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import dagster as dg
import pytest
import yaml
from dagster._utils.schedules import schedule_execution_time_iterator

from stp_pipelines.assets import archive_days
from stp_pipelines.definitions import archive_after_close, defs, market_data_after_close

NEW_YORK = ZoneInfo("America/New_York")
SCHEDULES = [market_data_after_close, archive_after_close]


def ticks(schedule, start, count):
    upcoming = schedule_execution_time_iterator(
        start.timestamp(), schedule.cron_schedule, schedule.execution_timezone
    )
    return [next(upcoming) for _ in range(count)]


def archived_at(tick):
    """The partitions the archive schedule asks for at a tick."""
    context = dg.build_schedule_context(
        scheduled_execution_time=tick, repository_def=defs.get_repository_def()
    )
    requests = archive_after_close.evaluate_tick(context).run_requests
    assert [r.run_key for r in requests] == [r.partition_key for r in requests]
    return [r.partition_key for r in requests]


def test_definitions_load_with_everything_in_them():
    dg.Definitions.validate_loadable(defs)
    graph = defs.resolve_asset_graph()
    assert {k.to_user_string() for k in graph.get_all_asset_keys()} == {
        "daily_bars",
        "parquet_archive",
    }
    assert {k.name for k in graph.asset_check_keys} == {"every_symbol_refreshed", "bar_quality"}


def test_every_schedule_and_sensor_is_off_until_someone_turns_it_on():
    repository = defs.get_repository_def()
    assert {s.name for s in repository.schedule_defs} == {s.name for s in SCHEDULES}
    for schedule in repository.schedule_defs:
        assert schedule.default_status is dg.DefaultScheduleStatus.STOPPED, schedule.name
    for sensor in repository.sensor_defs:
        assert sensor.default_status is dg.DefaultSensorStatus.STOPPED, sensor.name


def test_telemetry_is_off():
    settings = Path(__file__).parents[1] / "dagster_home" / "dagster.yaml"
    assert yaml.safe_load(settings.read_text())["telemetry"] == {"enabled": False}


@pytest.mark.parametrize("schedule", SCHEDULES, ids=lambda s: s.name)
def test_ticks_on_weekday_evenings_in_new_york_whatever_the_season(schedule):
    # Two weeks around each change of the clocks.
    for start in (datetime(2026, 10, 26, tzinfo=UTC), datetime(2027, 3, 8, tzinfo=UTC)):
        local = [tick.astimezone(NEW_YORK) for tick in ticks(schedule, start, 10)]
        assert {(t.hour, t.minute) for t in local} == {(20, 30)}
        assert [t.weekday() for t in local] == [0, 1, 2, 3, 4] * 2
        assert len({t.utcoffset() for t in local}) == 2, "the clocks changed in between"


def test_archive_ticks_cover_every_day_once_and_only_finished_ones():
    asked = []
    for tick in ticks(archive_after_close, datetime(2026, 10, 27, tzinfo=UTC), 120):
        days = archived_at(tick)
        assert days[-1] == archive_days.get_partition_keys(tick)[-1]
        asked += days
    first = datetime.fromisoformat(asked[0])
    assert asked == [(first + timedelta(days=n)).date().isoformat() for n in range(len(asked))]


def test_mondays_archive_the_weekend_too():
    assert archived_at(datetime(2026, 12, 21, 20, 30, tzinfo=NEW_YORK)) == [
        "2026-12-19",
        "2026-12-20",
        "2026-12-21",
    ]
    assert archived_at(datetime(2026, 12, 22, 20, 30, tzinfo=NEW_YORK)) == ["2026-12-22"]


def test_the_market_data_tick_asks_for_one_run():
    context = dg.build_schedule_context(
        scheduled_execution_time=datetime(2026, 12, 22, 20, 30, tzinfo=NEW_YORK),
        repository_def=defs.get_repository_def(),
    )
    assert len(market_data_after_close.evaluate_tick(context).run_requests) == 1
