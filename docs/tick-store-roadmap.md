# Roadmap: adding QuestDB as an optional tick store

Written 2026-12-30 for KDB+/q, and changed to QuestDB on 2026-12-31 ([why](#why-questdb-and-not-kdb)).
**All phases are built.** This extends
[t0-production-roadmap.md](t0-production-roadmap.md); its phases are lettered so they are not
confused with that document's.

The target: every fill is compared with the bid and ask at the moment it happened, and the cost of
trading is measured instead of estimated. DuckDB does this for everyone by default. QuestDB does the
same job for anyone who chooses to run it.

---

## Why, and why not

QuestDB is a database server built for time-ordered data such as quotes and trades. Adding it shows
that the tick store really can be swapped, and what running one as a separate service involves.

It does not make this platform better on its own. DuckDB has an `ASOF JOIN` too, the data here is
small, and a tick database stores ticks but does not supply them. So the useful feature, measured
execution cost, came first and does not depend on QuestDB.

### Why QuestDB and not KDB

KDB+/q was the first choice, because banks and hedge funds use it. Its free version, KDB-X Community
Edition, needs a sign-up that asks for a company name and a licence key per person. Its
[terms](https://kx.com/legal/community-edition-license-agreement-08-27/) also rule out a public demo and
published timings, and say nothing about CI or containers.

QuestDB is [Apache 2.0](https://github.com/questdb/questdb/blob/master/LICENSE.txt) with no sign-up or
key, so it can run in Docker, in CI and in a public demo. Its paid Enterprise edition is not needed
here. The connection test written for KDB-X is in the git history, at commit `1913643`.

## What changes and what does not

| Store | Today | With this roadmap |
|---|---|---|
| Postgres | Orders, executions, ledger | Unchanged, and still the only source of truth |
| DuckDB | Bars, dividends, and quotes and fills for cost analysis | Unchanged, and still the default |
| QuestDB | — | Optional: the same quotes and fills, chosen with `TICK_STORE=questdb` |

```mermaid
flowchart LR
    Bars[("DuckDB bars")] --> Gen["Synthetic quotes<br/><i>seeded</i>"]
    Gen --> Fill["Simulated venue"]
    Fill --> PG[("Postgres<br/>executions")]
    PG -->|outbox| Bus["Event bus<br/><i>memory or Kafka</i>"]
    Bus --> Writer["Tick writer"]
    PG -.->|backfill| Writer
    Writer --> Store{"TICK_STORE"}
    Store -->|duckdb, default| Duck[("DuckDB ticks")]
    Store -->|questdb, optional| Q[("QuestDB")]
    Duck --> TCA["Cost report"]
    Q --> TCA
```

Rules that hold in every phase:

- **Off by default.** A fresh fork still runs with no sign-up, as the
  [data source rules](t0-production-roadmap.md#market-data-sources-and-instrument-scope) require.
- **Never in the order path.** If the tick store is down, orders still fill and settle.
- **Rebuildable.** The tick store holds nothing that cannot be recreated from Postgres and the bars.
- **Labelled.** Quotes are synthetic and are marked so wherever they are shown.

---

## Phases

Each phase can be shown on its own and leaves `main` green. Sizes match the
[backlog](enhancement-backlog.md): S, M or L.

### Phase A — Quotes, and fills that use them *(M, no KDB)* — done

Fills were priced at random within ±0.05% of a bar's close. Measuring those against a quote would
have measured noise, so the fill model had to change first. Covers backlog items 6 and 30.

- [x] A seeded quote generator: the same symbol, bar and time always give the same bid and ask, with a
      wider spread for volatile or thinly traded symbols.
- [x] Every quote carries `source: 'synthetic'`.
- [x] Buys fill from the ask and sells from the bid, plus the market impact from
      `execution/tca.js`, which no backend code called before. Limit prices still hold.
- [x] Record the quote midpoint when an order is accepted (its arrival price), in a new migration.

**Done when** replaying an order gives the same quotes and fills, and a larger order costs more.

Two things worth knowing. Each fill's bid and ask are stored with it in Postgres, not worked out
again later: bars are restated after a split, which would change the answer. And a market order
reserves cash at the worst price it should see, not the last price, or a large one could fail to settle.

### Phase B — The tick store, on DuckDB *(M, no KDB)* — done

- [x] A small interface: `appendQuotes`, `appendFills`, `costReport`, `health`, `close`.
- [x] A DuckDB version using `ASOF JOIN`, selected by `TICK_STORE=duckdb` and used by default.
- [x] A writer subscribed to `executions.fills` through the existing event bus, so it works with
      either `EVENT_BUS` setting.
- [x] A backfill from Postgres at startup. Events are only wake-ups, and a new Kafka consumer group
      starts at the latest message, so earlier fills would otherwise be missing.
- [x] Fills keyed by execution id, so one delivered twice is stored once.
- [x] A shared set of tests that any tick store must pass.

**Done when** deleting the tick data and restarting rebuilds the same report.

The backfill also repeats every minute over recent fills. A Kafka consumer misses whatever is
published in the seconds before it is assigned its partitions, and a store that was down has to catch up.
`costReport` gives cost against arrival price and against the midpoint; VWAP is left to phase C.

### Phase C — Cost report *(M, no KDB)* — done

Covers backlog item 12.

- [x] Cost per order in basis points: against arrival price, against the midpoint at each fill, and
      against VWAP.
- [x] An API route, described in the OpenAPI document, and a panel in the UI labelled as synthetic.
- [x] Prometheus timing for tick store queries, labelled by operation as the other stores are.

**Done when** a filled order shows its cost, and the figures match a hand-worked example in the tests.

The route is `GET /api/orders/{id}/cost` and the panel is on the Order Blotter. There are no market trades
to take a VWAP from, so it is estimated as (high + low + close) / 3 of the bar each fill traded on, and
stored with the fill as its quote is. Fills are priced from the close, so on daily bars this figure says
more about the day than about the execution. Any tick store must now return the VWAP columns too.

### Phase D — Trial: go or stop *(S)* — done: go

- [x] Run QuestDB in Docker and reach it with [`pg`](https://node-postgres.com), the Postgres driver the
      backend already uses.
- [x] Check that a row sent twice is stored once, that prices and quantities stay exact, that rows are
      readable soon enough after they are written, and that each fill finds the right quote.
- [x] Check a restart: the data is still there, and the driver connects again.

**Go** if all of that works. **Otherwise** stop: phases A to C stand without it.

Run on 2026-12-31 with a throwaway store on QuestDB 10.4.0. It passed the shared tests from phase B, and
all 9,800 figures from 5,000 random fills and 20,000 quotes were identical to DuckDB's. After being killed
and started again it still had its rows, and the same connection pool carried on.

Learned from it, for phases E and F:

- **Store once:** `DEDUP SKIP KEYS` keeps the first of two rows, as DuckDB does. The key must include the time.
- **Reading straight after writing:** 25 of 60 rows were not readable yet. Calling `wait_wal_table` before
  each report fixed all of them.
- **Decimals:** a value with too many decimal places is refused, not rounded. Round it before sending.
- **Times:** send ISO text. The driver reads times back as local time, so do not return them as they are.
- **SQL:** there is no `FILTER`; use `CASE`. `ADD COLUMN IF NOT EXISTS` fails when the column is there.
- **A write that times out may still have been stored.** Sending it again is safe.
- **Startup:** the health port (9003) answers some seconds before the Postgres port (8812), so a health
  check must use the second.

### Phase E — The QuestDB store *(M)* — done

- [x] Quote and fill tables, with fills stored once per execution id.
- [x] The same five functions as the DuckDB store, with the cost report in QuestDB's SQL.
- [x] The shared tests from phase B pass against it, with matching figures.

**Done when** both stores give the same report from the same fills.

### Phase F — Connect it *(M)* — done

- [x] `TICK_STORE=questdb` with `QUESTDB_URL`, checked at startup like the rest of the config.
- [x] Values are passed as parameters, never joined into query text.
- [x] Timeouts and reconnection. With QuestDB down, the cost report says it is unavailable while orders
      and the readiness check carry on; the backfill catches up when it returns.
- [x] An optional service, in its own `docker-compose.questdb.yml`: off by default, reachable from this
      machine only, with telemetry off.
- [x] QuestDB in the local database tests (`npm run test:db`), running the shared tests. CI runs unit tests only.
- [x] Its timings appear on the Grafana chart beside DuckDB's.

**Done when** QuestDB can be stopped in the middle of an order and the order still settles.

The tests break the connection both ways, stuck and gone, and orders still settle on events alone. Fills
are inserted 100 rows at a time, because the first statement of 500 took over two seconds. If QuestDB's
data is deleted while the backend runs, restart the backend: only a start copies every fill again.

### Phase G — Document it *(S)* — done

- [x] README setup steps.
- [x] A runbook entry for "tick store unavailable".

---

## Order of work

**A → B → C → D → E → F → G.** A to C deliver the feature to everyone. D is the decision point, and
E to G happen only if it passes.

## Risks

| Risk | Response |
|---|---|
| QuestDB's Postgres support is partial | Phase D found the gaps, listed there; none blocks the store |
| Rows are not readable the moment they are written | Reports wait for them with `wait_wal_table` |
| Two stores drift apart | One set of tests, run against both |
| Synthetic costs are read as real | Labelled in the data, the API and the UI |

## Left out on purpose

- **Moving bars from DuckDB to QuestDB.** No speed problem to solve, and it would touch most backend tests.
- **Moving orders or the ledger.** They depend on Postgres row locks, constraints and transactions.
- **Real tick data.** The good sources need a sign-up, which the project's data rules exclude.
