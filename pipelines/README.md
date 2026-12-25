# Pipelines

A small [Dagster](https://dagster.io) project around the backend's HTTP API.

| Asset | What a run does |
| --- | --- |
| `daily_bars` | Asks the backend to download recent daily bars again for every symbol that has some. Check `every_symbol_refreshed` fails the run if a symbol was missed; check `bar_quality` warns about gaps, spikes, bad prices and stale series |
| `parquet_archive` | Has the backend export the order events, executions and journal lines of a UTC day to Parquet. One partition per finished day |

Dagster only calls the API. It never opens the DuckDB file, which the backend locks, or writes to
Postgres. It does not replace or start the backend's daily close, which keeps doing its own price
refresh.

Downloading bars can still reach the books: with Postgres, `POST /api/data/fetch` applies any split
or dividend it finds to the accounts, once each, as the same button in the app does. The daily close
normally gets there first.

## Run it

The backend must be running, on port 4000 unless `STP_API_URL` says otherwise. Copy `.env.example`
to `.env`, set `STP_API_KEY` to the backend's `API_KEY`, then:

```sh
docker compose up -d --build     # http://localhost:3005
```

Without Docker, from this folder (the variables must be set in the shell or in `.env`):

```sh
uv sync
DAGSTER_HOME="$PWD/dagster_home" uv run dagster dev -p 3005
```

To run something by hand, open **Catalog**, pick an asset and press **Materialize**. The archive takes a
range of days, up to 31 per run.

## Schedules are off

Both schedules run on weekdays at 20:30 New York time, after the backend's daily close, and are
**stopped** until you turn them on:

- `market_data_after_close` refreshes and checks the bars.
- `archive_after_close` archives the UTC day that just ended. On Mondays it also covers the weekend.

To turn one on, open **Automation** in the Dagster UI and flip its switch. Dagster remembers that in
its volume, so it stays on across restarts until you flip it back. It only runs while this container
and the backend are up. It has no holiday calendar: on a market holiday it finds nothing new.

Turning on `market_data_after_close` means downloads from Yahoo Finance every weekday.

## Test it

```sh
uv run ruff check && uv run ruff format --check && uv run pytest
```

The tests talk to a fake backend on this machine, and one of them fails if a schedule or sensor is
ever on by default.
