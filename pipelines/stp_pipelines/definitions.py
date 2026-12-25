import os
from datetime import UTC, timedelta

import dagster as dg

from stp_pipelines.assets import (
    NEW_YORK,
    StpApi,
    bar_quality,
    daily_bars,
    every_symbol_refreshed,
    parquet_archive,
)

# 20:30 in New York is after the backend's own daily close, which starts at 18:30, and past
# midnight UTC all year round, so the day's archive partition is complete.
AFTER_CLOSE = "30 20 * * 1-5"

market_data_job = dg.define_asset_job(
    "market_data", selection=dg.AssetSelection.assets(daily_bars), description="Bars, then checks"
)
archive_job = dg.define_asset_job(
    "archive", selection=dg.AssetSelection.assets(parquet_archive), description="Files of a UTC day"
)


@dg.schedule(
    job=market_data_job,
    cron_schedule=AFTER_CLOSE,
    execution_timezone=NEW_YORK.key,
    default_status=dg.DefaultScheduleStatus.STOPPED,
)
def market_data_after_close() -> dg.RunRequest:
    """Refresh and check the daily bars on weekday evenings."""
    return dg.RunRequest()


@dg.schedule(
    job=archive_job,
    cron_schedule=AFTER_CLOSE,
    execution_timezone=NEW_YORK.key,
    default_status=dg.DefaultScheduleStatus.STOPPED,
)
def archive_after_close(context: dg.ScheduleEvaluationContext) -> list[dg.RunRequest]:
    """Archive each UTC day that ended since the previous weekday's tick.

    Mondays also cover the weekend, when crypto trades and transfers can still be booked.
    """
    tick = context.scheduled_execution_time
    days = 3 if tick.astimezone(NEW_YORK).weekday() == 0 else 1
    today = tick.astimezone(UTC).date()
    keys = [(today - timedelta(days=n)).isoformat() for n in range(days, 0, -1)]
    return [dg.RunRequest(run_key=key, partition_key=key) for key in keys]


defs = dg.Definitions(
    assets=[daily_bars, parquet_archive],
    asset_checks=[every_symbol_refreshed, bar_quality],
    jobs=[market_data_job, archive_job],
    schedules=[market_data_after_close, archive_after_close],
    resources={
        "stp": StpApi(
            url=os.getenv("STP_API_URL") or "http://localhost:4000",
            # Shown in the UI as the variable's name, never its value.
            api_key=dg.EnvVar("STP_API_KEY"),
        )
    },
)
