# Roadmap: adding KDB+/q as an optional tick store

Written 2026-12-30. **Phases A to C are built; the rest is not.** This extends
[t0-production-roadmap.md](t0-production-roadmap.md); its phases are lettered so they are not
confused with that document's.

The target: every fill is compared with the bid and ask at the moment it happened, and the cost of
trading is measured instead of estimated. DuckDB does this for everyone by default. KDB+/q does the
same job for anyone who chooses to install it.

---

## Why, and why not

KDB+/q is widely used for tick data at banks and hedge funds, and its as-of join (`aj`) is made for
the question "what was the quote when this order filled?". Adding it shows that work in a realistic
setting.

It does not make this platform better on its own. DuckDB has an `ASOF JOIN` too, the data here is
small, and KDB stores ticks but does not supply them. So the useful feature, measured execution
cost, comes first and does not depend on KDB. Phases A to C are worth doing even if KDB is dropped.

## What changes and what does not

| Store | Today | With this roadmap |
|---|---|---|
| Postgres | Orders, executions, ledger | Unchanged, and still the only source of truth |
| DuckDB | Bars and dividends | Also quotes and fills for cost analysis, by default |
| KDB-X | — | Optional: the same quotes and fills, chosen with `TICK_STORE=kdb` |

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
    Store -->|kdb, optional| Q[("KDB-X")]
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

## Licensing

The free version is **KDB-X Community Edition**. Read on 2026-12-30:
[licence, version 1.1](https://kx.com/legal/community-edition-license-agreement-08-27/) and
[usage limits](https://code.kx.com/licensing/usage-restrictions.html). This is a reading of the
terms, not legal advice.

| Term | What it means here |
|---|---|
| Free for "personal or internal business use" | Running it on your own machine costs nothing |
| One instance, 16 GB RAM, 24 cores; 4 secondary threads and 16 connections per process | Far more than this needs. The backend uses one connection |
| No redistribution | No q binary, KX image or licence key in this repo or in a published image. Each person gets their own key |
| No making it available to others over a network | No public demo backed by q. Hosting the platform means `TICK_STORE=duckdb` |
| No publishing benchmarks without KX's written permission | No KDB timings or speed comparisons in the README, docs, issues or screenshots |
| No combining or linking with copyleft code | Check the licence of anything loaded into q |
| KX can end the licence on notice, and the software may report usage to KX | DuckDB must always be able to do the whole job |

**Ask KX first:** the terms do not mention CI or containers. Until KX confirms, KDB tests run on a
developer's machine only and there is no KDB service in `docker-compose.yml`.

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

### Phase D — Connection test: go or stop *(S, needs a KX key)*

The largest unknown is the Node client. [`node-q`](https://github.com/michaelwittig/node-q) is MIT
licensed but was last released in September 2023, and nothing found says it works with KDB-X.

- [x] Write the test: [`kdb/connection-test`](../kdb/connection-test/check.mjs). It covers the two points
      below, starts and stops its own q, and prints GO or STOP. It has run only against a stand-in for
      q's wire format, so its q code is still untried.
- [ ] Register with KX and install KDB-X. On Windows it runs only inside WSL, and the installer needs
      `curl` and `unzip`.
- [ ] Run the test: `cd kdb/connection-test && npm ci && npm run check`.
- [ ] From Node: connect with a password, write a batch, run a parameterised query, and reconnect
      after q restarts.
- [ ] Check symbols, 64-bit integers, nulls and timestamps in both directions. JavaScript dates stop at
      milliseconds, so time joins must stay inside q.

**Go** if all of that works. **Otherwise** try KX's Python client, `pykx`, in a small separate service.
If that fails too, stop: phases A to C stand without it.

Already known about `node-q` 2.7.0 on Node 22, for phase F:

- Its `timestamp()` type is some nanoseconds out when writing. Send times as longs and cast them in q.
- It refuses null inside a list. Send `Long.MIN_VALUE` for a missing long or time, and `NaN` for a float.
- By default it reads 64-bit integers as JavaScript numbers, which are not exact. Set `long2number: false`.
- A request has no timeout, and is never answered if the connection drops. The caller must add one.
- On Windows, WSL's port accepts connections for about a second after q exits, so reconnecting needs retries.

### Phase E — The q side *(M)*

- [ ] `kdb/schema.q`: `quote` and `fill` tables, with fills keyed by execution id.
- [ ] `kdb/tca.q`: the cost report using `aj`, returning the same columns as the DuckDB version.
- [ ] `kdb/eod.q`: save each day to its own partition on disk, and reload after a restart.
- [ ] q listens on loopback only and requires a user and password.
- [ ] Written from scratch. KX's `kdb-tick` repo has no licence file, so its code is not copied.

**Done when** the report survives a q restart and an end-of-day save.

### Phase F — Connect it *(M)*

- [ ] `TICK_STORE=kdb` with `KDB_HOST`, `KDB_PORT`, `KDB_USER` and `KDB_PASSWORD`, checked at startup
      like the rest of the config.
- [ ] Values are passed to q as arguments, never joined into query text.
- [ ] Timeouts and reconnection. With q down, the cost report says it is unavailable while orders and
      the readiness check carry on; the backfill catches up when q returns.
- [ ] The shared tests from phase B pass against KDB, with matching figures. They are skipped when no
      KDB is configured, so CI needs no licence.

**Done when** q can be stopped in the middle of an order and the order still settles.

### Phase G — Document it *(S)*

- [ ] README setup steps, including WSL and where each person gets a key.
- [x] `kc.lic`, `k4.lic` and KDB data folders in `.gitignore`. Done at the start of phase D, before any
      key reached a checkout.
- [ ] A runbook entry for "tick store unavailable".

---

## Order of work

**A → B → C → D → E → F → G.** A to C deliver the feature to everyone. D is the decision point, and
E to G happen only if it passes.

## Risks

| Risk | Response |
|---|---|
| `node-q` does not work with KDB-X | Phase D finds out before any q code is written |
| KX changes or ends the free licence | DuckDB is the default and does the whole job |
| A licence key is committed | Ignore rules go in before the first key is used |
| Two stores drift apart | One set of tests, run against both |
| Synthetic costs are read as real | Labelled in the data, the API and the UI |

## Left out on purpose

- **Moving bars from DuckDB to KDB.** No speed problem to solve, and it would touch most backend tests.
- **Moving orders or the ledger.** They depend on Postgres row locks, constraints and transactions.
- **Real tick data.** The good sources need a sign-up, which the project's data rules exclude.
- **A full tickerplant, real-time and historical database setup.** One q process is enough here.
