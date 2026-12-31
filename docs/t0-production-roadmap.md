# Roadmap: a T+0 pipeline that is actually production ready

The target: an order enters, flows through pre-trade risk, execution, allocation and
settlement **the same day**, and every step of that journey is visible in a UI that also does
portfolio management and puts AI tools next to real data. Production ready means it survives a
restart, a bad actor, a concurrent user and a 3am page.

This document is deliberately blunt about the distance between that and what exists. It is
ordered so that each phase leaves the app working and demoable, and so that nothing early
gets rebuilt later.

---

## What already exists and does not need rebuilding

- **Post-trade engine** (`backend/src/posttrade/`) — trade capture, enrichment, confirmation
  matching, settlement instruction and DVP settlement, fails management, double-entry cash
  ledger, position keeping, custodian reconciliation, PDF reporting. Pure, deterministic,
  tested. This is the asset the rest of the plan is built around.
- **Replay/backtest engine** and the indicator + performance analytics libraries.
- **Observability**: Prometheus instrumentation, Grafana provisioning, RED metrics by route.
- **Operational baseline** (added in this pass): security headers, bounded bodies, liveness vs
  readiness probes, graceful drain on SIGTERM, structured logs with request correlation.

## The honest gap list

| # | Gap | Why it blocks the goal |
|---|---|---|
| 1 | No order/execution domain — no table, no state machine, no intake API | The Blotter and Portfolio pages render `frontend/src/data/mockData.js`. The lifecycle the UI monitors does not exist as data. |
| 2 | Nothing durable except bars; sessions and settlement runs are in-memory maps | A restart loses trade history. Unacceptable for anything settlement-related. |
| 3 | ~~DuckDB is the only store~~ *(closed)* | Postgres is in for the OLTP side, with a migration runner applied at boot; DuckDB keeps bars. |
| 4 | Post-trade runs as a batch procedure over supplied fills | T+0 settlement is continuous and event-driven, with intraday cash and securities availability checks. |
| 5 | No append-only event log *(table exists, nothing writes to it)* | `order_events` is in the schema. Until the state machine lands, no state transition is reconstructible and there is no audit trail to show anyone. |
| 6 | One shared API key, embedded in the browser bundle | No users, no roles, no maker-checker approvals for the steps that need a human signature. |
| 7 | Polling only | Lifecycle monitoring needs push (SSE) or the UI is always stale. |
| 8 | No backups or secrets handling *(container, migrations and alert rules done)* | Still not deployable by anyone but its author, on the machine it was written on. |
| 9 | AI tools cannot see the platform's own data; no evals, no prompt audit, no cost budget | "AI tools" that can't answer "why did order X fail" are a demo, not a tool. |
| 10 | No load test, no e2e test, no accessibility pass | Nothing establishes that it works under real volume or for real users. |

---

## Market data sources and instrument scope

This is an educational project that each person forks and runs on their own machine; it is
never hosted. That sets two rules for market data:

1. **No API keys.** Every source must work without signing up for anything, so a fresh fork
   runs end to end with nothing but `docker compose up`.
2. **Offline by default.** The default source is seeded synthetic data and committed CSV
   fixtures. Live sources are opt-in.

| Asset class | Source | Role |
|---|---|---|
| US equities and ETFs | Seeded synthetic generator and CSV fixtures (default); Yahoo Finance via `yahoo-finance2` (opt-in) | Tradeable |
| Equity options | **Derived**: model-priced (Black-Scholes, binomial tree for American exercise) from the underlying's bars, realised volatility, Yahoo dividends and the Treasury curve | Tradeable |
| US Treasuries | **Derived**: a generated set of notes and bonds priced off the [US Treasury daily par yield curve](https://home.treasury.gov/resource-center/data-chart-center/interest-rates) (CSV/XML) | Tradeable |
| FX | [ECB euro reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html), via the [Frankfurter](https://www.frankfurter.app/) JSON API | **Reference only**: converting and reporting values in USD |
| Corporate and municipal bonds | — | **Out of scope**: no free, keyless, machine-readable price feed |

What follows from this:

- **The ledger stays USD-only.** FX rates are read for conversion and reporting; FX never
  enters orders, positions or settlement. Making FX tradeable would mean balances per
  currency, T+2 spot settlement and revaluation, and is not planned.
- **The Treasury curve is used twice**: to price Treasuries and as the options model's
  risk-free rate.
- **Derived prices are labelled.** Every bar and price records its `source`
  (`synthetic`, `fixture`, `yahoo`, `derived`, `ecb`, `treasury`), so a model price can never
  be mistaken for a market price. Options have no real implied volatility, skew or bid-ask
  spread; Treasuries have no real dealer quotes.
- **No quote or order-book data.** None of the keyless sources provide it, so execution-cost
  analysis and surveillance run on synthetic quotes.
- **Yahoo is unofficial.** It needs no key but can break, rate-limit or change format without
  notice, which is why it is not the default. Its terms cover personal use: fetch on your own
  machine, and never commit Yahoo data to this repo — fixtures are synthetic or tiny.
- **Keyed providers are deliberately excluded** (FRED, Polygon, Databento, Alpaca, and
  others). They are good sources, but they would make every fork depend on a sign-up.

Implementing this needs an **instrument master** table — asset class, currency, contract
size, expiry, coupon, settlement cycle — so risk, settlement and the ledger read how to treat
a trade from the instrument instead of assuming US equities, plus a separate FX rates table
that reporting reads from.

---

## Phases

Each phase is independently demoable and leaves `main` green.

### Phase 0 — Operational baseline *(complete)*

Make the process behave like a service before adding surface to it.

- [x] Security headers, bounded request bodies, `trust proxy`
- [x] Liveness vs readiness split; graceful drain on SIGTERM with a hard deadline
- [x] Structured JSON logging with request-id correlation and credential redaction
- [x] Boot-time config validation — fail fast and loudly on a bad or unsafe configuration
- [x] Dockerfile + compose for the app itself, joined to the existing monitoring stack
- [x] Prometheus alert rules and a runbook for each one

### Phase 1 — The order domain, on a real transactional store *(in progress)*

The foundation everything else stands on. Nothing here is UI work.

- [x] Introduce **Postgres** for the OLTP side; DuckDB stays the analytical store for bars. A migration tool, checked in, applied at boot. *(`db/postgres.js` — instrumented pool, readiness ping, closed on drain; `db/migrate.js` — numbered files, one transaction, advisory lock, checksums. Optional in dev, required in production.)*
- [x] Schema, first cut (`001_order_domain.sql`): `orders` with optimistic-concurrency
      `version`, `executions` unique per `(venue, venue_exec_id)`, append-only `order_events`,
      and `idempotency_keys` storing the original response body.
- [x] Remaining schema: `allocations`, `positions`, and the journal that cash movements are read from.
- [x] Tests against a real Postgres (run locally; CI runs only lint and unit tests).
- [x] An explicit order state machine — `NEW → PENDING_RISK → WORKING → PARTIALLY_FILLED →
      FILLED → ALLOCATED → SETTLED`, plus `REJECTED` and `CANCELLED` — where transitions are
      the only way state changes, illegal transitions throw, and each one appends an event.
- [x] Order intake API with **idempotency keys**, so a retried submission cannot double-book.
- [x] Optimistic concurrency on every order write.

### Phase 2 — Straight-through flow, driven by events

- [x] Pre-trade risk gate on the intake path, reusing `agents/riskEngine.js`.
- [x] A simulated execution venue that fills working orders against replayed bars, emitting
      partial fills — so the blotter shows real movement.
- [x] Run settlement **per trade, on settlement date**, rather
      than as a batch over supplied fills. T+0 means same-day, with intraday cash and
      securities availability checked before the instruction goes out.
- [x] Fails handling and the exception queue as first-class, queryable state.

### Phase 3 — Real-time UI on real data

- [ ] SSE endpoint publishing lifecycle events; the frontend subscribes and updates live.
- [ ] Replace `mockData.js` — Order Blotter, Portfolio, Dashboard and Agent Activity read the
      real API. Delete the mock module in the same commit so nothing silently falls back.
- [ ] Order ticket UI: enter, amend, cancel, with the risk decision shown before submission.
- [ ] A per-order lifecycle timeline rendered from the event log — the single screen that
      makes "straight-through processing" legible.
- [ ] Portfolio management: live positions, cash, realized/unrealized P&L, exposure by
      symbol and asset class, all derived from the ledger rather than recomputed in the UI.
- [ ] Table virtualization and pagination — a blotter with 10k rows must not freeze a tab.

### Phase 4 — Identity and approvals

- [ ] Real users: session cookies, hashed credentials, login/logout. The browser stops
      carrying a shared platform key.
- [ ] Roles — trader, ops, compliance, read-only — enforced server-side per route.
- [ ] Maker-checker: the state transitions that need a human signature cannot be made by the
      same user who proposed them, and the approval is an event like any other.

### Phase 5 — AI tools worth the name

- [ ] Ground the copilot in the platform's own data: a tool-calling loop over read-only
      queries against orders, positions and the event log, so "why did order X fail to
      settle" is answerable and every answer cites the events it used.
- [ ] Compliance narration reads the real event log rather than a supplied summary.
- [ ] An eval suite: a fixed set of questions with expected citations, run in CI, so a model
      or prompt change cannot silently regress.
- [ ] Prompt/response audit trail, and a per-user token budget with the spend on the
      dashboard next to the trading metrics.

### Phase 6 — Hardening

- [ ] Load test the intake path; publish a latency SLO and alert on it.
- [ ] Backup and restore, rehearsed — a documented restore from a cold backup.
- [ ] Playwright e2e covering submit → fill → settle, run in CI.
- [ ] Accessibility pass on every page; keyboard-only operation of the blotter.
- [ ] Security review: dependency audit, authz test per route, secrets out of env files.

### Optional — Measured execution costs and QuestDB

Planned separately in [tick-store-roadmap.md](tick-store-roadmap.md). DuckDB stays the default, and QuestDB is never
required to run the platform.

---

## Things that will not be true, and should be said out loud

Even at the end of this roadmap, this is a **simulation**. It does not connect to a real
venue, a real custodian, or a real payment rail; the market data is delayed and free; the
"counterparty" is a deterministic stub. The regulatory shapes it models — CAT-style
reporting, DVP settlement, maker-checker — are architectural references, not compliance.
That is a fine thing for it to be. It stops being fine the moment the README implies
otherwise, so the README says it plainly and should keep saying it.
