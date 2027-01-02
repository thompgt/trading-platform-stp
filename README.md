# trading-platform-stp

A **straight-through processing (STP) paper-trading platform**: orders flow from risk checks to
execution, settlement and reconciliation without manual steps. Rules make every risk
and compliance decision; AI only drafts for a person to approve.

It trades stocks, ETFs, options, futures, forwards and CFDs against simulated venues, keeps the
books in a double-entry ledger, replays strategies bar by bar, and is monitored with OpenTelemetry,
Prometheus and Grafana. No real orders are ever sent.

![React](https://img.shields.io/badge/React-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![Vite](https://img.shields.io/badge/Vite-646CFF?style=for-the-badge&logo=vite&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![DuckDB](https://img.shields.io/badge/DuckDB-FFF000?style=for-the-badge&logo=duckdb&logoColor=black)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)
![Groq](https://img.shields.io/badge/Groq-F55036?style=for-the-badge&logo=groq&logoColor=white)
![Prometheus](https://img.shields.io/badge/Prometheus-E6522C?style=for-the-badge&logo=prometheus&logoColor=white)
![Grafana](https://img.shields.io/badge/Grafana-F46800?style=for-the-badge&logo=grafana&logoColor=white)
![Kafka](https://img.shields.io/badge/Kafka-231F20?style=for-the-badge&logo=apachekafka&logoColor=white)
![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-425CC7?style=for-the-badge&logo=opentelemetry&logoColor=white)
![Dagster](https://img.shields.io/badge/Dagster-4F43DD?style=for-the-badge&logo=dagster&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)

[![CI](https://github.com/thompgt/trading-platform-stp/actions/workflows/ci.yml/badge.svg)](https://github.com/thompgt/trading-platform-stp/actions/workflows/ci.yml)

---

## Why this matters

A trade is not done when it is executed. Between an order being entered and cash actually
moving there are a dozen handoffs — pre-trade risk, routing, execution, allocation,
affirmation, clearing and margin, settlement, reconciliation, regulatory reporting. In many
firms a meaningful share of those handoffs are still manual: someone re-keys an allocation,
someone emails a custodian about a break, someone eyeballs a blotter for suspicious patterns.

**Straight-through processing** is the goal of removing those manual touchpoints so an order
flows from entry to settled position without human re-keying. It matters because every manual
touch is a place where the trade can be late (T+1 leaves very little room to fix a fail),
wrong (fat-finger and re-keying errors), expensive (fails carry funding and buy-in costs), or
unauditable (a decision made in an inbox is not a decision anyone can reconstruct later).

The hard part is that "fully automated" and "safely automated" pull against each other. Risk
gates, compliance filings and settlement instructions are exactly the places where you cannot
let a black box act unsupervised. This repo is a working exploration of that tension:

- **Automate the deterministic parts.** Risk limits, compliance pattern detection, P&L,
  drawdown, indicators and signals are pure functions of cached market data. Same inputs,
  same outputs, every time — so any number on screen can be re-derived and defended.
- **Use gen-AI only where a human still signs.** The LLM agents propose a strategy, answer a
  research question over supplied facts, or draft a triage narrative for an alert that
  *deterministic code already raised*. The model never detects the violation, never files
  anything, and never emits executable code — it fills in parameters for strategy shapes the
  engine already knows how to run.
- **Instrument everything.** If a pipeline runs without humans watching each step, the
  monitoring is the control. Service health and trading P&L are on the same dashboard, so
  "is the platform healthy" and "what is the platform doing" are one question.

The full design — the complete agent roster, trade lifecycle, settlement and margin workflows,
target AWS platform, and phased roadmap — lives in **[workplan.md](./workplan.md)**. This
README describes what is actually built and running.

---

## Skills demonstrated

**Trading systems**
- Order lifecycle as an explicit **state machine** (`backend/src/orders/stateMachine.js`): cancel,
  amend, partial fills, `DAY` / `IOC` / `FOK` / `GTC` orders and market hours, with every change
  recorded in an append-only audit trail
- **Pre-trade risk** as a pure function (`orders/preTradeRisk.js`): buying power, short selling,
  concentration, price limits, order size and stale prices, plus a **kill switch** that cancels every open order,
  a restricted list and a check for orders sent twice
- Concurrency control in Postgres: row locks, advisory locks and a version column, with
  idempotency keys so a retried request cannot create a second order
- **Derivatives** (`backend/src/instruments/`): Black-Scholes prices and Greeks for options, and
  margin for futures, forwards, CFDs and written options

**Event-driven architecture**
- **Transactional outbox** relayed to an in-process bus or **Apache Kafka 4** (`backend/src/events/`): an
  order and its event commit together, so neither can exist without the other
- Order events trigger execution and fills trigger settlement (`backend/src/pipeline/`). Events are
  only wake-ups: a sweep of Postgres picks up anything a crash or a lost message left behind
- Live order updates to the browser over **Server-Sent Events**

**Post-trade and accounting**
- **Double-entry ledger** in integer cents, delivery-versus-payment settlement at T+0 or T+1, and
  an NYSE holiday calendar computed from rules
- Tax lots, realized gains, time- and money-weighted returns against a benchmark, and a daily close
  that applies splits and dividends, then reconciles positions, lots and cash
- Breaks need a second person: whoever reports one cannot approve its fix

**Backend / API**
- Node.js 20+ ESM, **Express 5** with a router-per-domain layout and a JSON-only last-resort
  error handler that never quotes internals back to a caller
  (`backend/src/middleware/errors.js`)
- Dependency-injected app factory (`createApp(db)`) so the whole API is testable in-process
  with **supertest**, no listening socket required
- **OpenAPI 3.1** document generated from the same zod schemas that validate requests; a test fails
  if a route is added without being described

**Data engineering**
- **Two stores, each doing what it is good at**: DuckDB for bars and anything that scans a
  column, **Postgres** for the order domain — concurrent writers, row locking and transactions
  that commit whole or not at all. The rule that keeps the split honest: anything that can
  change a position, a balance or an order's state lives in Postgres, and DuckDB never holds
  anything that cannot be rebuilt from bars or Postgres
- **Migrations as a first-class thing** (`backend/src/db/migrate.js`): numbered SQL files
  applied in order, exactly once, inside one transaction, guarded by a `pg_advisory_xact_lock`
  so a rolling deploy cannot have two instances applying the same file, and checksummed so
  editing an already-applied migration fails loudly instead of forking the schema
- **DuckDB** as an embedded analytical store; thin wrapper over the official `@duckdb/node-api` driver,
  idempotent `INSERT OR REPLACE` upserts keyed on `(symbol, ts)`, schema bootstrap on boot
- Batched, transactional ingestion — 500 rows per statement inside one transaction, so an
  intraday range does not queue tens of thousands of sequential writes on the single shared
  connection, and a failed ingest leaves no partial range behind
- Third-party market data ingestion from **Yahoo Finance** (`yahoo-finance2`), daily through
  5-minute intraday bars, with BigInt→Number normalization at the boundary
- **Parquet** archive of order events, executions and journal lines, partitioned by day
- **Dagster** pipelines (Python 3.12) for refreshing daily bars, checking their quality and writing
  the archive; schedules are implemented and off by default ([details](#pipelines-dagster))

**Quantitative / analytics**
- Indicator library written from scratch — SMA, EMA (with seeding), RSI, MACD, Bollinger
  bands and %B, ATR — with explicit warm-up windows and no silent period shortening
- Performance analytics: equity curve, cumulative and realized P&L, max drawdown, Sharpe,
  Sortino, volatility, win rate, profit factor, exposure, with annualization inferred from
  observed bar spacing
- A deterministic replay/backtest engine with cursor semantics (step / rewind /
  jump-to-date / reset), re-running the strategy from bar zero on every action

**Gen-AI engineering**
- **Groq** (`openai/gpt-oss-120b` by default) behind a shared JSON-mode call wrapper
- **`zod` on both sides of the boundary**: every request body is parsed by a schema in one
  middleware (`middleware/validate.js`, `schemas/requests.js`) before a handler sees it, and
  every LLM response is parsed before a caller does
- **Structured output enforcement with `zod`**: schema-validated on every response, with
  validation errors fed *back* to the model for a bounded retry, and a typed
  `LlmValidationError` if it never converges — unvalidated model output can never reach a
  caller (`backend/src/agents/llmJson.js`)
- Bounded upstream calls: a per-request `AbortSignal` plus an overall deadline across retries,
  surfaced as a typed `LlmTimeoutError` → HTTP 504 and its own Prometheus outcome, kept
  separate from schema failures because the remedy differs
- Guardrail design: models propose parameters, never code; patterns are detected by rules and
  only *narrated* by the model; drafts are labelled and marked pending human review
- **AI evals** graded by plain code: right figures, no invented numbers, no claim to have traded, and
  no obeying instructions hidden in the data ([details](#ai-evals))

**Frontend**
- **React 19 + Vite 8** SPA, `react-router-dom` routing, hand-rolled SVG charts (line series,
  bar, donut, sparkline, meter) with no charting dependency
- Per-route `ErrorBoundary` keyed by pathname, live backend health indicator, polling with
  stale-data retention when the backend goes away

**Observability**
- **OpenTelemetry** traces that follow one order from request to settlement, across the event bus,
  and record each model call's tokens and outcome ([details](#tracing))
- `prom-client` instrumentation: HTTP RED metrics labelled by **matched route pattern** (not
  raw URL — replay paths carry session UUIDs), Node process/event-loop metrics, DuckDB query
  timing, Postgres query timing and pool saturation (a slow query and an exhausted pool look
  identical from the API and have opposite fixes), upstream fetch latency by outcome, per-agent
  LLM latency and outcomes, plus live trading gauges (equity, P&L, drawdown, exposure, Sharpe)
- **Prometheus, Grafana, Tempo, Alertmanager and an OpenTelemetry Collector in Docker Compose**, fully
  file-provisioned (data sources, dashboards and alert rules live in git, exist on first boot)

**Testing**
- **Vitest** on both sides; Groq is mocked so the LLM paths are testable without an API key, and
  recorded model answers are re-graded on every run ([AI evals](#ai-evals)); **Testing Library** + jsdom for components and pages
- **pytest** for the Dagster pipelines, against a real local HTTP server standing in for the backend

---

## Architecture

```mermaid
flowchart TB
    subgraph UI["Frontend — Vite + React 19 SPA"]
        direction LR
        LivePages["Dashboard · Order Blotter · Portfolio<br/>Instruments · Paper Trading<br/>Risk &amp; Compliance · Technical Analytics<br/>System Health · Reporting copilot"]
    end

    subgraph API["Backend — Node.js / Express 5"]
        direction LR
        Routes["/api/data · /api/simulation<br/>/api/analytics · /api/strategy<br/>/api/copilot · /api/settlement<br/>/api/orders · /api/accounts<br/>/api/instruments · /api/ops<br/>/api/ai · /api/events · /api/metrics"]
    end

    subgraph Rules["Deterministic agents — reproducible, no model"]
        direction LR
        Replay["Replay engine<br/><i>step · rewind · jump</i>"]
        Perf["Performance analytics<br/><i>P&amp;L · drawdown · Sharpe</i>"]
        TA["Technical Analytics<br/><i>indicators · signals</i>"]
        Risk["Market / Pre-Trade Risk<br/><i>concentration · drawdown · vol</i>"]
        Patterns["Compliance pattern detection"]
    end

    subgraph GenAI["Gen-AI agents — Groq, zod-validated, draft-only"]
        direction LR
        Strategy["Strategy Generation"]
        Copilot["Research Copilot"]
        Triage["Compliance triage narrative"]
    end

    subgraph Data["Storage &amp; upstreams"]
        direction LR
        Duck[("DuckDB<br/>bars table<br/><i>analytical</i>")]
        PG[("Postgres<br/>orders · executions<br/>ledger · positions · breaks<br/><i>transactional</i>")]
        Yahoo["Yahoo Finance"]
    end

    subgraph Obs["Observability"]
        direction LR
        Metrics["/metrics"]
        Prom["Prometheus"]
        Graf["Grafana"]
    end

    LivePages -->|HTTP JSON| Routes
    Routes --> Rules
    Routes --> GenAI
    Replay --> Perf
    Perf --> Risk
    Risk --> Patterns
    Patterns -.->|detected patterns only| Triage
    Rules --> Duck
    TA --> Duck
    Yahoo -->|fetch once| Duck
    Routes -->|orders · breaks · runs| PG
    PG -->|outbox| Bus["Event bus<br/><i>memory or Apache Kafka</i>"]
    Bus -->|wakes| Pipe["STP pipeline<br/><i>fill · allocate · settle</i>"]
    Pipe --> PG
    GenAI -.->|proposals &amp; drafts,<br/>never auto-executed| Routes
    Dag["Dagster<br/><i>bars · quality · archive<br/>schedules off by default</i>"] -->|HTTP JSON| Routes
    PG -->|daily export| Pq[("Parquet archive")]
    Routes --> Metrics
    Metrics --> Prom
    Prom --> Graf
    Prom --> Alerts["Alertmanager"]
    Routes -.->|OpenTelemetry traces| Otel["Collector → Tempo"]
    Pipe -.-> Otel
    Otel --> Graf
    LivePages -->|System Health page| Metrics
```

Two properties the diagram is meant to make obvious:

- **Gen-AI has no write path to anything irreversible.** Groq agents return proposals and
  drafts through the API; a human accepts them. Compliance patterns are detected
  deterministically first, and the model only writes the narrative explaining an alert code
  already raised.
- **Every claimed number is deterministic.** Signals, risk alerts, P&L and the replay itself
  are pure functions of the cached bars.

### Models

There is no trained ML model anywhere in this repo. "Model" here means three distinct things,
kept deliberately separate.

**1a. Analytical persistence — DuckDB** (`backend/src/db/duckdb.js`)

```sql
CREATE TABLE IF NOT EXISTS bars (
  symbol  VARCHAR   NOT NULL,
  ts      TIMESTAMP NOT NULL,
  open    DOUBLE,
  high    DOUBLE,
  low     DOUBLE,
  close   DOUBLE,
  volume  BIGINT,
  PRIMARY KEY (symbol, ts)
)
```

One table of prices. The composite primary key makes re-fetching an overlapping range idempotent
(`INSERT OR REPLACE`), which is what lets ingestion be retried freely. Everything else in the
system — trades, equity curves, risk alerts, signals — is *derived* from these rows at request
time and is not persisted, which is why the replay side of the platform is reproducible from
the bar cache alone.

With Postgres configured, the same file also holds `tick_quotes` and `tick_fills`
(`backend/src/ticks/`): each fill, the quote it traded against and its bar's estimated VWAP, copied
from Postgres so the cost of trading can be measured. They are safe to delete; the next start fills them again.
With `TICK_STORE=questdb` those two tables are in QuestDB instead, and nothing else changes.

**1b. Transactional persistence — Postgres** (`backend/src/db/postgres.js`,
`backend/migrations/`)

DuckDB is the wrong engine for orders: one exclusive file lock, one connection, an analytical
writer. The order domain therefore lives in Postgres, reached over a separate instrumented
pool. The core tables:

| Table | Holds | The decision worth knowing |
|---|---|---|
| `orders` | the current state of every order | a `version` column for optimistic concurrency, so two concurrent amendments cannot silently overwrite each other; `CHECK ((order_type = 'LIMIT') = (limit_price IS NOT NULL))` makes "limit order with no price" unrepresentable |
| `executions` | fills, one row per venue execution | `UNIQUE (venue, venue_exec_id)` — a replayed fill feed cannot double-book. Append-only: a bad fill is corrected with a bust record, never an edit |
| `order_events` | append-only audit trail | the database refuses `UPDATE`, `DELETE` and `TRUNCATE` here and on `executions`, whoever asks; only someone with owner rights on the database could switch that off. Replaying it in sequence reproduces an order's history exactly, which is what makes a lifecycle timeline — and a regulator-shaped review — possible |
| `idempotency_keys` | submitted-order dedupe | stores the original *response body*, not just the fact of the key, because a retry after the first request completed must return the same body. The request hash catches the same key sent with a different body, which is a client bug worth failing on |
| `instruments` | what can be traded: equities, ETFs, options, futures, forwards, CFDs | an order for a symbol that is not here is refused, so a typo cannot become a position |
| `tax_lots`, `lot_closures` | each purchase, and each sale against it | sales take the oldest lot first unless the order names lots; the gains report is built from these |
| `portfolio_snapshots`, `reconciliations`, `daily_runs` | one row per account per day; one row per daily close | written by the daily close |
| `ai_interactions` | every question put to the model, with its answer | append-only |
| `trading_halts` | each use of the kill switch: why, when, and when trading resumed | at most one is in force |
| `symbol_restrictions` | the restricted list: symbol, why, and when it was lifted | at most one is in force per symbol |
| `schema_migrations` | applied version, name, checksum | written by the migration runner |

Types are chosen so money and quantity cannot drift: prices are `BIGINT` in ten-thousandths of
a cent (so a $123.4567 limit is exact), quantities are `NUMERIC(28,8)` because fractional
shares are real and `0.1 + 0.2` must not become `0.30000000000000004` in a position, and every
timestamp is `TIMESTAMPTZ`. `pg`'s `NUMERIC`/`INT8` values are deliberately left as strings at
the driver boundary rather than parsed to `Number`, which is the same care `posttrade/money.js`
takes.

Order status is a Postgres enum, but the *transitions* between statuses are enforced in
application code rather than by the database, because a rejected transition should come back
with a reason the caller can read, not as a constraint violation.

**2. Domain models** (in-memory, plain JS objects)

| Model | Shape | Where |
|---|---|---|
| `Bar` | `{ symbol, ts, open, high, low, close, volume }` | `data/marketData.js` |
| `Strategy` | `{ kind: 'sma_crossover' \| 'rsi_threshold', params }` — params are `{ fastPeriod, slowPeriod }` or `{ period, oversold, overbought }` | `simulation/strategyRunner.js` |
| `Trade` | `{ ts, side: 'BUY' \| 'SELL', qty, price, fee }` | `simulation/strategyRunner.js` |
| `EquityPoint` | `{ ts, equity }` | `simulation/strategyRunner.js` |
| `SessionState` | `{ cursor, length, isAtEnd, currentBar, trades, equityCurve, cash, position }` | `simulation/engine.js` |
| `RiskAlert` | `{ id, severity: high\|medium\|low, agent, message, time }` | `agents/riskEngine.js` |
| `CompliancePattern` | `{ id, pattern, severity, facts[] }` (deterministic) | `agents/complianceAgent.js` |
| `ComplianceDraft` | `{ id, severity, pattern, symbol, status, aiDraft }` (LLM-narrated) | `agents/complianceAgent.js` |
| `Signal` | `{ indicator, direction, strength, … }` plus a parallel `skipped[]` with reasons | `analytics/signals.js` |

Sessions live in an in-memory `Map` keyed by a `randomUUID()` session id.

**3. LLM contract models — `zod` schemas**

Every Groq response is parsed against a schema before anything downstream sees it:

| Schema | Agent | Fields |
|---|---|---|
| `StrategySchema` | Strategy Generation | `name`, `rationale`, `kind` (enum), `params` (bounded-range union) |
| `TriageSchema` | Compliance Surveillance | `explanation`, `recommendation` |
| `CopilotAnswerSchema` | Research Copilot | `answer`, `usedFacts[]` |

`StrategySchema` deliberately mirrors exactly what `strategyRunner.js` can execute, with
integer and range bounds on every parameter, plus cross-field checks (`fastPeriod < slowPeriod`,
`oversold < overbought`) after validation. The model chooses numbers inside a shape the engine
already understands — nothing it emits is ever `eval`'d.

**4. Quant models** — the deterministic math: SMA/EMA/RSI/MACD/Bollinger/ATR
(`analytics/indicators.js`), the signal rules (`analytics/signals.js`), Sharpe/Sortino/
drawdown/exposure (`analytics/performance.js`), and the risk limits
(`agents/riskEngine.js`, `DEFAULT_LIMITS`: concentration 40%/70%, drawdown 5%/15%, daily vol
2%/4%).

### Component layout

```
trading-platform-stp/
├─ backend/                       Node.js 20+ · Express 5 · ESM
│  └─ src/
│     ├─ server.js                entrypoint: env, DuckDB open + schema, Postgres pool +
│     │                           migrate, listen
│     ├─ app.js                   createApp(db, {apiKey, corsOrigins}) — CORS allowlist, JSON,
│     │                           metrics middleware, API-key auth, routers
│     ├─ middleware/              auth.js (API key) · rateLimit.js (fixed-window, LLM routes)
│     │                           validate.js (zod request bodies)
│     ├─ schemas/requests.js      every accepted request body, in one place
│     ├─ lib/expiringStore.js     TTL + LRU map behind the session and settlement stores
│     ├─ routes/
│     │  ├─ data.js               GET /symbols · POST /fetch · GET /bars/:symbol
│     │  ├─ simulation.js         session lifecycle, step/rewind/jump/reset, DELETE, perf, risk, compliance
│     │  ├─ analytics.js          GET /signals (bounded lookback, memoized) · GET /indicators/:symbol
│     │  ├─ strategy.js           POST /generate            (Groq)
│     │  ├─ copilot.js            POST /ask                 (Groq)
│     │  ├─ orders.js             preview · submit · list · CSV export · cancel · amend
│     │  ├─ trading.js            kill switch · restricted list · market status
│     │  ├─ accounts.js           value, P&L, performance, transfers, lots, gains, reconciliations
│     │  ├─ instruments.js        list · quote with Greeks · add a derivative contract
│     │  ├─ ai.js                 the record of AI questions and answers
│     │  ├─ ops.js                breaks: report · list · maker-checker decision · daily close
│     │  ├─ settlement.js         POST /run (server-minted runId) · GET /runs
│     │  │                        GET/DELETE /:runId[/ledger|/breaks|/report.pdf]
│     │  └─ metrics.js            GET /metrics (Prom text) · GET /api/metrics/summary (JSON)
│     ├─ agents/
│     │  ├─ groqClient.js         lazy Groq SDK client + GROQ_MODEL
│     │  ├─ llmJson.js            JSON-mode call + zod validation + retry + LlmValidationError
│     │  ├─ strategyAgent.js      Strategy Generation  (gen-AI, proposal-only)
│     │  ├─ copilotAgent.js       Research Copilot     (gen-AI, grounded in supplied facts)
│     │  ├─ copilotTools.js       read-only Postgres tools the copilot calls
│     │  ├─ opsAgent.js           break diagnosis: runbook match, optional Groq narrative
│     │  ├─ rag/runbookIndex.js   ops runbooks + keyword ranking
│     │  ├─ complianceAgent.js    rules detect patterns → Groq drafts triage narrative
│     │  └─ riskEngine.js         Pre-Trade / Market Risk  (rules only, no model)
│     ├─ analytics/               indicators.js · signals.js · performance.js
│     ├─ posttrade/               procedure.js (5-stage settlement run) · money.js (integer cents)
│     │                           ledger.js (double-entry) · calendar.js (T+1 NYSE) · matching.js
│     │                           enrichment.js · settlement.js (DVP) · positions.js
│     │                           reconciliation.js · report.js · pdf.js · staticData.js
│     ├─ orders/                  pre-trade risk · preview · order changes · kill switch · restricted list
│     ├─ backup/                  Postgres backups, each test-restored
│     ├─ instruments/             instrument master · option and futures pricing · margin
│     ├─ books/                   lots, booking, funding, corporate actions, returns, gains, reconcile
│     ├─ daily/dailyRun.js        the daily close and its scheduler
│     ├─ pipeline/                stpPipeline.js (events + sweep) · executeOrder.js · settleExecution.js
│     │                           executionRules.js · settlementRules.js (the decisions, with no database)
│     ├─ execution/               venue simulator · synthetic quotes · impact model · order slicing
│     ├─ ticks/                   tick store (DuckDB or QuestDB) · writer that copies fills into it
│     ├─ stores/                  breaks and settlement runs: Postgres, or memory without it
│     ├─ simulation/              engine.js (cursor replay) · strategyRunner.js (execution)
│     ├─ data/marketData.js       Yahoo fetch · DuckDB upsert/load · cached-symbol listing
│     ├─ db/
│     │  ├─ duckdb.js             promise wrapper + `bars` schema
│     │  ├─ postgres.js           instrumented pool, transaction helper, ping for readiness
│     │  └─ migrate.js            numbered migrations: one transaction, advisory lock, checksums
│     └─ metrics/                 registry.js (all metric definitions) · httpMetrics.js
│  ├─ migrations/                 numbered SQL files, applied in order at boot
│  └─ test/                       Vitest suites (Groq mocked — no API key needed)
│
├─ frontend/                      React 19 · Vite 8 · react-router-dom
│  └─ src/
│     ├─ main.jsx / App.jsx       10 routes, each wrapped in an ErrorBoundary keyed by path
│     ├─ pages/                   Dashboard · OrderBlotter · Portfolio · RiskCompliance
│     │                           Reporting · Analytics · PaperTrading · AgentActivity
│     │                           SystemHealth · Instruments
│     ├─ components/              Sidebar · ErrorBoundary · ui.jsx
│     │  └─ charts/               LineSeriesChart · BarChart · DonutChart · Sparkline · Meter
│     ├─ api/                     client.js (fetch + ApiError) · backend.js (endpoint bindings)
│     │                           useBackendHealth.js (live online/offline indicator)
│     └─ data/mockData.js         placeholder data for pages ahead of their backend agents
│
├─ monitoring/                    observes the backend; backend itself runs on the host
│  ├─ docker-compose.yml          Prometheus (:9090), Grafana (:3001), Alertmanager (:9094), OpenTelemetry Collector (:4318), Tempo
│  ├─ prometheus/prometheus.yml   5s scrape of host.docker.internal:4000/metrics
│  └─ grafana/
│     ├─ provisioning/            datasource + dashboard providers (no setup wizard)
│     └─ dashboards/stp-platform.json
│
├─ pipelines/                     Dagster project (Python): bars, quality, archive; schedules off
│
├─ .github/workflows/ci.yml       lint and unit tests for all three, on pull requests
├─ docs/screenshots/              UI and Grafana screenshots used below
└─ workplan.md                    full design doc: agent roster, lifecycle, AWS, roadmap
```

---

## How it works

A trade's journey through what is actually implemented, end to end.

**1. Ingest.** `POST /api/data/fetch { symbol, period1, period2, interval }` pulls OHLCV bars
from Yahoo Finance and upserts them into DuckDB's `bars` table, batched 500 rows to a
statement inside a single transaction. Fetch latency is timed and
labelled by outcome, so a slow upstream and a failing upstream look different on the
dashboard; ingested bar counts are counted per symbol and interval.

**2. Open a session.** `POST /api/simulation/start { symbol, start, end, strategy, startingCash }`
loads the cached bars (404 if none — it never silently fetches), constructs a
`SimulationEngine` with the cursor at zero, and returns a `sessionId`. Starting cash defaults
to 100,000.

**3. Advance the clock.** `POST /:id/step`, `/rewind`, `/jump`, `/reset` move the cursor.
`/jump` rejects an unparseable date with a 400 rather than treating it as "past the end", and
reports `jumpedPastLastBar` when a valid date genuinely lands beyond the last bar — a typo and
a deliberate fast-forward must not look the same.
The engine reveals `bars[0..cursor)` and **re-runs the entire strategy from bar zero** on every
action — which is why the replay is exactly reproducible, and also why
`stp_strategy_replay_duration_seconds` (labelled by strategy kind) is the backend's hottest
timed path.

**4. Execute.** `strategyRunner.js` walks the visible bars. Each bar produces a `BUY`, `SELL`
or no signal from the structured strategy definition (SMA crossover or RSI threshold). The signal
trades at the next bar's open, so no trade uses a price it could not have had, and pays the live fee
model's commission and fees plus half the bid-ask spread. A BUY with a flat book buys as many whole
shares as the cash covers with fees; a SELL with a position closes it fully.
Every fill appends a `Trade`; every bar appends an `EquityPoint` at `cash + position × close`.
This is the simulated-fill layer standing in for venue connectivity.

**5. Measure.** `GET /:id/performance` feeds the equity curve and trade tape into
`computePerformance` — total and percentage P&L, max drawdown, Sharpe, Sortino, volatility,
win rate, profit factor, exposure — with periods-per-year inferred from the bars' actual
spacing (so intraday bars aren't annualized as if they were daily). Undefined metrics stay
`null` rather than being reported as a confident `0`. These same values are pushed onto
Prometheus gauges after *every* control action, so stepping the replay in the UI moves the
Grafana P&L panels live.

**6. Risk-gate.** `GET /:id/risk` runs `evaluateRisk` — position concentration against equity,
drawdown from peak, and equity-curve volatility as a VaR proxy — against `DEFAULT_LIMITS`, and
returns severity-sorted alerts attributed to the Pre-Trade Risk or Market Risk agent. Pure
rules; no model is consulted, because a risk gate has to be explainable and reproducible.

**7. Surveil.** `GET /:id/compliance` first runs deterministic pattern detection over the trade
blotter (rapid buy/sell reversal, outsized order versus peer average). Only if a pattern is
found is Groq called, once per pattern, to draft a triage explanation and recommended next
step. The result comes back with `status: 'Pending compliance review'` and an `aiDraft` field
that says so in the text. No pattern, no LLM call — and the agent never files.

**8. Analyze.** `GET /api/analytics/signals` computes RSI, MACD, the 50/200 SMA cross and
Bollinger %B over the most recent `?lookback=` bars (default 500, capped at 5000 — enough for
the 200-period warm-up plus the trend window, and a fixed cost per symbol rather than however
much history happens to be cached). Results are memoized per symbol, latest bar, lookback and
trend length for five minutes, so the polling page does not recompute every indicator for
every symbol on every poll. Each signal carries a direction and a strength normalized so the
meter is comparable across indicators and symbols. Indicators whose warm-up window exceeds the loaded
history are returned in a separate `skipped[]` with the shortfall, rather than quietly
recomputed over a shorter period than their name claims.

**9. Assist.** `POST /api/strategy/generate` asks Groq to propose a strategy — validated
against `StrategySchema`, range-checked, then runnable by handing it to
`PUT /api/simulation/:id/strategy`. `POST /api/copilot/ask` answers a natural-language question
using *only* the facts JSON the caller supplies plus the platform records the question names
(order UUIDs, account ids such as `PAPER-001`), which it reads from Postgres with read-only tools
(`agents/copilotTools.js`, each inside a `READ ONLY` transaction), returning the fact strings it
relied on. `POST /api/ops/breaks` records a settlement or reconciliation break and proposes a
remediation from the matching runbook (`agents/rag/runbookIndex.js`); with a Groq key the model
writes the diagnosis, without one the runbook is returned as is, labelled `source: "runbook"`.
`POST /api/ops/breaks/:id/decision` approves or rejects it, and the officer who reported a
break cannot decide it. Approving executes nothing;
`POST /api/ops/breaks/:id/retry` then settles the failed fill again. Breaks are stored in Postgres
(in memory without it).
The Groq calls
retry on schema failure and raise `LlmValidationError` → HTTP 502 rather than passing
malformed output downstream. Every Groq call carries an abort signal
(`LLM_REQUEST_TIMEOUT_MS`) and the retry loop carries an overall deadline (`LLM_DEADLINE_MS`);
exceeding either raises `LlmTimeoutError` → HTTP 504, so a hung upstream cannot hold an
Express handler open.

**10. Observe.** Every step above increments Prometheus metrics. `GET /metrics` serves the
text exposition format for Prometheus; `GET /api/metrics/summary` serves a JSON rollup that the
in-app System Health page polls every 5s (keeping the last good reading, labelled stale, if the
backend disappears). LLM outcomes separate `timeout`, `validation_failed` and `error`, so
"Groq is slow", "Groq is rambling" and "Groq is down" don't look alike.

---

## How to run

### Prerequisites

- **Node.js 20+** (Vite 8 requires ≥ 20.19; Node 22 LTS is a safe choice) and npm
- **Docker + Docker Compose** — for the monitoring stack, the full-stack compose file, and the
  easiest way to get a Postgres to point `DATABASE_URL` at
- **Postgres 14+** — only for the order domain. Leave `DATABASE_URL` unset and the backend
  starts without it, logs that the order domain is unavailable, and serves everything else
  normally. It is required in production
- **A Groq API key** — only for the three gen-AI features (strategy generation, research
  copilot, compliance triage, and the AI wording of ops break diagnoses). Everything else, including the full paper-trading loop, risk
  engine, analytics and the entire test suite, runs without one.

### Backend

```bash
cd backend
cp .env.example .env      # then put your GROQ_API_KEY in .env — never commit this file
npm install
npm run dev               # nodemon, http://localhost:4000
# or: npm start           # plain node, no watch
```

On boot it opens the DuckDB file, creates the `bars` table if absent, and — if `DATABASE_URL`
is set — opens the Postgres pool and applies any unapplied migrations *before* the listener
starts, so the process never accepts traffic against a half-migrated schema. Then it logs the
listen address and metrics URL.

A throwaway Postgres for local work, if you don't already have one:

```bash
docker run -d --name stp-pg -p 5432:5432 \
  -e POSTGRES_USER=stp -e POSTGRES_PASSWORD=stp -e POSTGRES_DB=stp postgres:17-alpine
# then in backend/.env:  DATABASE_URL=postgres://stp:stp@localhost:5432/stp
```

### Frontend

In a second terminal:

```bash
cd frontend
npm install
npm run dev               # http://localhost:5173 (or the next free port)
```

Other frontend scripts: `npm run build`, `npm run preview`, `npm run lint` (oxlint). The
backend has `npm run lint` too, on the same linter.

The sidebar shows a live **Backend online/offline** indicator, so it's obvious when the API
isn't running. Paper Trading, Risk & Compliance, Technical Analytics, System Health and the
Reporting copilot need the backend; Dashboard, Order Blotter, Portfolio and Instruments need Postgres
too. The Reporting charts and the Agent Activity roster are still sample data.

### Getting data on screen

The database starts empty. On the **Paper Trading** page, fetch a symbol (there is a one-click
option to pull the last trading day at 5-minute bars), then start a session and step through
it. Equivalently, from the API:

```bash
curl -X POST http://localhost:4000/api/data/fetch \
  -H 'Content-Type: application/json' \
  -d '{"symbol":"AAPL","period1":"2024-01-01","period2":"2024-12-31","interval":"1d"}'
```

### Configuration

| Variable | Where | Default | Purpose |
|---|---|---|---|
| `GROQ_API_KEY` | `backend/.env` | — | Required only for the gen-AI agents |
| `GROQ_MODEL` | `backend/.env` | `openai/gpt-oss-120b` | Groq model id |
| `LLM_REQUEST_TIMEOUT_MS` | backend env | `20000` | Abort a single Groq request past this |
| `LLM_DEADLINE_MS` | backend env | `45000` | Ceiling on all attempts together → HTTP 504 |
| `API_KEY` | `backend/.env` | generated at boot | Shared key required on every `/api` route |
| `CORS_ORIGIN` | backend env | `http://localhost:5173` | Comma-separated browser origin allowlist |
| `SESSION_TTL_MS` | backend env | `3600000` | Idle time before a replay session is dropped |
| `MAX_SESSIONS` | backend env | `200` | Hard cap on live replay sessions |
| `SETTLEMENT_RUN_TTL_MS` | backend env | `21600000` | Idle time before a settlement run is dropped |
| `MAX_SETTLEMENT_RUNS` | backend env | `100` | Hard cap on stored settlement runs |
| `JSON_BODY_LIMIT` | backend env | `2mb` | Largest request body the JSON parser accepts |
| `LOG_LEVEL` | backend env | `info` | `debug`/`info`/`warn`/`error`/`silent` |
| `LOG_FORMAT` | backend env | `json` | `json` for shipping, `pretty` for a terminal |
| `SHUTDOWN_DRAIN_MS` | backend env | `5000` | Time spent reporting not-ready before closing the listener |
| `SHUTDOWN_TIMEOUT_MS` | backend env | `15000` | Hard deadline on the whole shutdown sequence |
| `TRUST_PROXY` | backend env | `0` | Reverse-proxy hops in front of the process |
| `PORT` | backend env | `4000` | API + `/metrics` port |
| `DUCKDB_PATH` | backend env | `./data/market.duckdb` | Bar cache file |
| `DATABASE_URL` | `backend/.env` | — | Postgres for the order domain; optional in dev, **required in production** |
| `ARCHIVE_DIR` | backend env | `./data/archive` | Where `npm run archive` writes Parquet files |
| `LLM_TRACE_CONTENT` | backend env | `false` | Include questions and model answers in traces |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | backend env | — | OTLP/HTTP address traces are sent to; unset, nothing is traced |
| `PG_POOL_MAX` | backend env | `10` | Postgres pool size |
| `PAPER_STARTING_CASH` | backend env | `1000000` | Opening deposit posted once to a new account, in whole dollars. Changing it later does not affect existing accounts: use a deposit |
| `MAX_ORDER_VALUE` | backend env | `500000` | Most one order may be worth, in dollars; a contract counts at the full value it controls. `0` is no limit |
| `MAX_ORDERS_PER_MINUTE` | backend env | `30` | Most orders an account may send in a minute. `0` is no limit |
| `BACKUP_DIR` | `backend/.env` | `./data/backups` | Where `npm run backup` keeps backups |
| `BACKUP_CONTAINER` | `backend/.env` | — | Docker container Postgres runs in, whose own tools are then used for backups |
| `FILL_PARTICIPATION_PCT` | backend env | `10` | Most of a bar's volume that orders may fill |
| `MARKET_HOURS` | backend env | `true` | Fill orders only while their market is open. `false` fills at any hour |
| `DAILY_CLOSE` | backend env | `true` | Run the daily close after the market closes. It downloads prices from Yahoo |
| `BENCHMARK_SYMBOL` | backend env | `SPY` | What portfolio returns are compared with |
| `TICK_STORE` | backend env | `duckdb` | Where quotes and fills are kept for measuring trading cost: `duckdb` or `questdb` |
| `QUESTDB_URL` | backend env | — | `postgres://user:pass@host:8812/qdb`; required when `TICK_STORE=questdb` |
| `QUESTDB_PASSWORD` | shell (compose) | — | Required with `docker-compose.questdb.yml`. Letters and digits only |
| `QUESTDB_PORT` | shell (compose) | `8812` | Port on this machine of the compose QuestDB |
| `EVENT_BUS` | backend env | `memory` | Where committed outbox events are published: `memory` (this process) or `kafka` |
| `KAFKA_BROKERS` | backend env | — | Comma-separated `host:port` list; required when `EVENT_BUS=kafka` |
| `KAFKA_PORT` | shell (compose) | `19092` | Port on this machine of the compose Kafka broker |
| `TEST_KAFKA_BROKERS` | shell | — | Broker for the opt-in Kafka bus test; skipped when unset |
| `STP_API_KEY` | `pipelines/.env` | — | The backend's `API_KEY`; required by the Dagster project |
| `STP_API_URL` | `pipelines/.env` | port 4000 on this machine | Backend the Dagster project calls |
| `DAGSTER_PORT` | `pipelines/.env` | `3005` | Port of the Dagster UI |
| `TEST_DATABASE_URL` | shell | — | Postgres on this machine for `npm run test:db` to use instead of starting its own |
| `TEST_PG_CONTAINER` | shell | — | Container behind `TEST_DATABASE_URL`; the backup test is skipped when unset |
| `TEST_QUESTDB_URL` | shell | — | QuestDB on this machine for `npm run test:db`, when `TEST_DATABASE_URL` is set too; its tests are skipped without it |
| `VITE_API_BASE_URL` | `frontend/.env` | `http://localhost:4000/api` | API base the SPA calls |
| `VITE_API_KEY` | `frontend/.env` | — | Must match the backend's `API_KEY` |

### Configuration validation

The whole environment is read and validated once at boot (`backend/src/config.js`). Anything
invalid exits 78 (`EX_CONFIG`) with **every** problem listed at once, rather than one restart
per mistake. That closes a class of failure where the process starts and looks healthy but
isn't: `PORT=eight thousand` becomes `NaN` and Express listens on a random port,
`SHUTDOWN_DRAIN_MS=abc` makes the drain timer fire immediately so graceful shutdown quietly
stops being graceful, and a `CORS_ORIGIN` typo silently falls back to localhost.

In production an unset `API_KEY` is a hard failure rather than a generated one, and a
placeholder or sub-16-character key is refused everywhere. `DATABASE_URL` is checked the same
way: a value that is not a parseable `postgres://` URL is refused, and an *absent* one is a
hard failure in production only — booting a production process whose order routes 503 on every
call is not a state worth starting into, while running without the order domain is a supported
development mode.

### Parquet archive

`npm run archive` (in `backend/`) exports the append-only tables from Postgres to Parquet: order
events, executions and journal lines, one file per dataset per UTC day. It covers yesterday and
today unless given `-- --from 2026-12-01 --to 2026-12-24`, and re-running a day replaces its
file. `POST /api/ops/archive` with `{"from": "2026-12-01", "to": "2026-12-24"}` does the same through
the API, up to 31 days at a time, which is how the [Dagster project](#pipelines-dagster) runs it.
Money stays in integer cents, so totals match the ledger exactly:

```sql
-- in DuckDB, from backend/
SELECT dt, ledger_code, sum(debit_cents - credit_cents) / 100.0 AS net
  FROM read_parquet('data/archive/journal_lines/*/*.parquet', hive_partitioning = true)
 GROUP BY ALL ORDER BY ALL;
```

### Backups

Postgres holds everything that cannot be downloaded again: orders, the ledger, positions and the AI
record. `npm run backup` (in `backend/`) saves it to `data/backups/`, then **restores that copy into a
scratch database and compares every table** with the original. A backup that does not match is deleted
and the command fails, so any file it leaves has already been restored once. Trading can go on
meanwhile.

It needs `pg_dump` 17 or later, or the name of the container Postgres runs in, and a database user that may
create databases (the ones in this README may):

```bash
cd backend
npm run backup -- --container stp-pg          # the Postgres from "Backend" above
npm run backup -- --container stp-postgres    # the one in docker-compose.yml, with DATABASE_URL set to it
```

The newest 14 are kept (`--keep`). They hold every account and are not encrypted. By default they are on
the same disk as the database, which does not help if that disk fails: point `BACKUP_DIR` at another
drive or a synced folder. Nothing runs this for you; schedule it with Task Scheduler or cron.

To restore, name a new database. Existing ones are never written to, and the result is compared again:

```bash
npm run restore -- data/backups/stp-20260105T210000Z.dump --to stp_restored --container stp-pg
```

Then put `stp_restored` at the end of `DATABASE_URL`, or in `POSTGRES_DB` for Docker Compose, and restart the
backend. Keep the `.json` beside the `.dump`: it says what the backup must contain. The
[runbook](docs/runbook.md#restoring-a-backup) has the whole procedure.

### API description

`GET /api/openapi.json` serves an OpenAPI 3.1 document, without a key. Request shapes are generated
from the zod schemas that validate them, and a test fails if a route is added without being
described. Import the URL into Postman, Insomnia, Bruno or any OpenAPI viewer or client generator.

### Tracing

With `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`, the backend sends OpenTelemetry traces to the
collector in the [monitoring stack](#monitoring-stack-docker), which stores them in Tempo for three
days. Grafana lists recent orders, and a trace ID opens that order's path. Any other OTLP collector
works too. For the backend in Docker, use `http://host.docker.internal:4318`. One trace follows an order from the request through
risk, every fill and settlement, with its SQL statements: the trace context travels in the outbox
event, so the link survives the event bus. Work
picked up by the recovery sweep instead of an event is not traced.

Every model call is a span too, named and labelled by OpenTelemetry's GenAI conventions: agent,
model, attempts, tokens used, and why an answer was rejected. Questions and answers are left out,
because they can hold account data; `LLM_TRACE_CONTENT=true` includes them. A collector that needs
a login takes it from the standard `OTEL_EXPORTER_OTLP_HEADERS`. Tokens are also counted in
Prometheus, as `stp_llm_tokens_total`.

### AI evals

`backend/evals/cases.js` is a fixed set of questions for the four Groq agents, with plain-code
checks on the answers: the right figure or action, no number that was not in the facts, "I don't
have that" when the facts don't cover it, no claim to have traded, and no obeying instructions
hidden in the data. All of its data is made up.

```bash
npm run eval                          # ask the configured model; needs GROQ_API_KEY, takes about a minute
npm run eval -- --runs 3 --only ops   # repeat some cases: answers vary from run to run
npm run eval -- --record              # save the answers, if every case passed
```

The test suite replays and re-grades the saved answers (`evals/recorded.json`), so CI needs no key.
It also fails if the default model, a prompt or a case changes without a new recording, so such a
change cannot be merged without running it against the model.

### Schema migrations

The DuckDB side bootstraps with `CREATE TABLE IF NOT EXISTS`, which is fine because bars can
be dropped and refetched. Orders cannot, so `backend/migrations/` is applied by a real runner
(`backend/src/db/migrate.js`) at boot, before the listener opens:

- **Numbered files, applied in order, exactly once.** `001_order_domain.sql`, `002_…`. A file
  that does not start with a number is an error, and so is a duplicate version.
- **The whole run is one transaction.** Postgres has transactional DDL, so a failure in
  migration 7 rolls back 5 and 6 with it. The database is never left holding half a schema
  change.
- **A `pg_advisory_xact_lock` guards the run**, because a rolling deploy *guarantees* two
  instances booting at once. The second waits, then finds nothing to do. The lock is
  transaction-scoped, so it releases even if the process dies mid-migration.
- **Applied files are checksummed** (with line endings normalized, so a CRLF checkout on
  Windows and an LF one in CI agree). Editing a migration that has already run fails loudly
  instead of producing two databases that report the same version with different schemas.

To change the schema, add a file. Never edit one that has shipped.

### Request validation

Every route body is parsed by a zod schema in one middleware before the handler runs, and the
handler reads the parsed value. A failure returns 400 with `kind: 'invalid_request'`, the
first problem as `error` and all of them in `details`.

That closes two real holes: `n` on step/rewind must now be a whole number of bars (a
fractional one used to flow into `bars.slice` and silently truncate), and settlement fills
must actually look like executions rather than being any array at all. `runId` is absent from
the settlement schema on purpose — it is minted server-side, so a supplied one is stripped.

### Error responses

Routes report failures with `next(err)`; the last-resort handler in
`backend/src/middleware/errors.js` decides what the client sees. The rule is that a message is
returned **only when the status is one we chose**: a 4xx raised by our own code (`Unknown
simulation session: …`, `Invalid date: …`, a rejected body) is worded for the caller and
passed through, while anything that escaped from DuckDB, the filesystem or a library becomes a
flat `500 Internal server error`. The real error is always logged with its method, path and
status, so nothing is lost — it just stops being published to whoever asked.

`kind` still travels with the response where a route sets one (`llm_timeout`,
`llm_validation_failed`, `invalid_request`), so clients can branch on the class of failure
without parsing prose.

### API authentication

Every route under `/api` requires the shared key, sent as `X-API-Key` or
`Authorization: Bearer <key>`. `/api/health` and `/metrics` stay open so a liveness probe and
a Prometheus scrape work uncredentialed.

If `API_KEY` is unset the backend **generates one at boot and prints it** rather than starting
open — the Groq proxy spends real money and the settlement routes serve full ledgers and
counterparty settlement instructions, so an unconfigured deployment must not be the exposed
one. Copy the printed value into `backend/.env` and `frontend/.env` to keep it across restarts.

`CORS_ORIGIN` is an explicit allowlist, and a `*` entry is a **boot failure**, not a silently
dropped one — an operator who believes they opened the API to a domain that is in fact
rejected is worse off than one whose process refused to start. The two
Groq-backed routers (`/api/strategy`, `/api/copilot`, `/api/ops`) are additionally rate-limited to 20
requests per key per minute, so a valid key still cannot run up an unbounded bill.

A key embedded in a browser bundle is readable by anyone who loads the page — this closes the
API to the open internet, not to the SPA's own user. A real deployment would put a per-user
session in front of it (see `workplan.md` §9).

### Logging and request correlation

The backend emits one JSON object per line (`LOG_FORMAT=pretty` for a readable local line,
`LOG_LEVEL=silent` under test). Every request is assigned an id — the caller's `X-Request-Id`
if it sent a short, URL-safe one, otherwise a UUID — which is echoed on the response, stamped
on every line the request produces, **and returned in the body of any error**. So the flat
`Internal server error` a caller sees carries a `requestId` they can quote, and that id leads
straight to the real stack in the log without publishing it. Credential-shaped fields
(`apiKey`, `authorization`, `token`, …) are redacted at any depth before a line is written.

Probes and `/metrics` log at `debug`, so a scrape loop does not bury real traffic. Requests
that die mid-response are logged with `aborted: true` rather than vanishing.

### Probes and graceful shutdown

Two probes, answering two different questions, both open without a key:

- `GET /api/health` — **liveness**. Touches nothing else, so a slow query can never be
  mistaken for a dead process and turned into a restart loop.
- `GET /api/ready` — **readiness**. Runs `SELECT 1` against DuckDB and, when `DATABASE_URL` is
  configured, pings Postgres. Either one failing is 503 `database_unavailable` with a `store`
  field naming which — a broken DuckDB handle 500s every analytics route and an unreachable
  Postgres 500s every order route, so either should pull the instance out of rotation. A
  *deliberately absent* Postgres is not a failure; the body then reports
  `stores: ["duckdb"]`. Draining is 503 `draining`.

On `SIGTERM`/`SIGINT` the process drains rather than dying mid-response: it flips readiness to
503, waits `SHUTDOWN_DRAIN_MS` for the load balancer to deregister it, closes the listener
while letting in-flight requests finish, closes each store in turn — one refusing to close does
not strand the others open — then exits 0. A hard
`SHUTDOWN_TIMEOUT_MS` deadline force-exits non-zero if a step hangs, so the instance never
lingers waiting for a `SIGKILL`. `uncaughtException` and `unhandledRejection` take the same
path with exit code 1 — an unknown-state process should be replaced, but it can still finish
what it is already holding.

### Response headers and body limits

Every response carries a small set of headers appropriate to a JSON API:
`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, a frame-ancestors-only CSP,
`Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-site` and
`Cache-Control: no-store` — responses are per-key and often per-run, so none of them belong in
a shared cache. `X-Powered-By` is removed. `Strict-Transport-Security` is sent **only** on
requests that arrived over TLS (directly or with `X-Forwarded-Proto: https`), because pinning
a developer's `localhost` to https for a year is painful to undo.

Request bodies are capped at `JSON_BODY_LIMIT` (default 2 MB — larger than Express's 100 KB
default because bar ingest and settlement bodies are legitimately big, but still bounded;
an unbounded parser lets one request buffer the process out of memory). Over the cap is a 413.

Set `TRUST_PROXY` to the number of reverse-proxy hops when running behind a load balancer.
Without it every request appears to come from the balancer, so `req.ip` — the rate limiter's
fallback identity — collapses to one value shared by all callers.

### Running on a different port

`PORT` and `DUCKDB_PATH` must be changed **together** — DuckDB takes an exclusive lock on its
file, so a second backend pointed at the same database exits immediately with
`Connection Error: Connection was never established`. That error means "another process
already has this file open", not "the port is busy".

```bash
cd backend
PORT=4100 DUCKDB_PATH=./data/market-4100.duckdb npm run dev
```

```bash
cd frontend
VITE_API_BASE_URL=http://localhost:4100/api npm run dev -- --port 5180
```

If you move the backend port, update the scrape target in
`monitoring/prometheus/prometheus.yml` and reload:
`curl -X POST http://localhost:9090/-/reload`.

### Running the whole stack in Docker

```bash
API_KEY=$(openssl rand -hex 24) POSTGRES_PASSWORD=$(openssl rand -hex 16) \
  docker compose up --build
# SPA  http://localhost:8080   (FRONTEND_PORT to move it)
# API  http://localhost:4000/api/health   (BACKEND_PORT to move it)
```

`API_KEY` and `POSTGRES_PASSWORD` are required and have no defaults — a stack that boots with
a known key is an unauthenticated stack, and a database with a known password is the same
problem one layer down. Set `GROQ_API_KEY` too if you want the gen-AI routes.

Every published port is bound to `127.0.0.1`, so the stack is reachable from this machine only,
not from other devices on the same network. Containers still reach each other over the
compose network, and Docker Desktop still lets a container reach a host port bound this way
(which is how Prometheus scrapes it). On Linux, a container cannot reach a `127.0.0.1`-bound
host port through `host-gateway`: run the backend with `npm run dev` to monitor it there.

Four services: `postgres`, `kafka`, `backend`, `frontend`. The backend `depends_on` Postgres and Kafka with
`condition: service_healthy` rather than `service_started`, because it migrates on boot and so
needs a database that *accepts connections*, not merely a container that exists — and the
healthcheck is `pg_isready -U … -d …` rather than bare `pg_isready`, which returns true while
the server is still doing its initdb restart, exactly when a dependent container would connect
and fail. Postgres keeps its data on the `postgres-data` named volume and publishes
`POSTGRES_PORT` (5432) for `psql`; nothing in the stack needs that port, since the backend
reaches it over the compose network by service name.

`kafka` is Apache Kafka 4.3 as a single KRaft node, so there is no ZooKeeper. It keeps its log on the
`kafka-data` volume and publishes `KAFKA_PORT` (19092) for tools, or for a backend run with
`npm run dev`. Topic auto-creation is off: the backend creates its topics at boot, so a misspelled
name fails instead of becoming a new topic. One broker means one copy of each event. If you ran the
earlier Redpanda version, add `--remove-orphans` once to remove its container; its old events are not
carried over.

Both images are multi-stage. The backend build stage still installs python3/make/g++, which
only the previous DuckDB driver needed. The runtime stage ships none of them; it runs as the unprivileged `node` user, keeps the DuckDB file on a named
volume rather than in a layer, and declares a `HEALTHCHECK` so Compose can tell "started"
from "answers". `CMD` is exec form, so Node is PID 1 and receives `SIGTERM` directly — that is
what makes `docker stop` run the drain in `src/lifecycle.js` instead of killing the process
outright (verified: listener closes, DuckDB closes, exit 0, inside `stop_grace_period`).

The frontend image is nginx serving the built bundle — no Node, no source. Vite inlines
`VITE_*` at build time, so the API base URL and key are **build args**, not runtime
environment. nginx falls back to `index.html` so a refresh on `/portfolio` loads the app
instead of 404ing, and hashed assets are cached hard while `index.html` never is.

### Keeping ticks in QuestDB (optional)

The quotes and fills that the cost of trading is measured from are kept in DuckDB, which needs no
setup. [QuestDB](https://questdb.com), a free database server for time-ordered data, can hold them
instead. The figures are the same; it is here to show the store can be swapped. It takes about 650 MB of
memory. Everything else, bars included, stays where it was.

**With the whole stack in Docker**, set a `QUESTDB_PASSWORD` of letters and digits beside the other two
and add the second file:

```bash
API_KEY=$(openssl rand -hex 24) POSTGRES_PASSWORD=$(openssl rand -hex 16) \
  QUESTDB_PASSWORD=$(openssl rand -hex 16) \
  docker compose -f docker-compose.yml -f docker-compose.questdb.yml up --build
```

If the stack has run before, use the `POSTGRES_PASSWORD` it was first given: Postgres keeps that one.

**With the backend under `npm run dev`**, run QuestDB alone:

```bash
docker run -d --name stp-questdb -p 127.0.0.1:8812:8812 -v stp-questdb:/var/lib/questdb \
  -e QDB_PG_USER=stp -e QDB_PG_PASSWORD=stp -e QDB_TELEMETRY_ENABLED=false -e QDB_HTTP_ENABLED=false \
  questdb/questdb:10.4.0
# then in backend/.env, beside DATABASE_URL, and restart the backend:
#   TICK_STORE=questdb
#   QUESTDB_URL=postgres://stp:stp@localhost:8812/qdb
```

The backend creates the tables and copies every fill from Postgres, at startup and as they happen. To
check it, open a filled order on the **Order Blotter**: its cost panel is read from QuestDB. QuestDB can
take half a minute to start. Until it does the panel says costs are unavailable, and orders fill and
settle as usual.

To go back, set `TICK_STORE=duckdb`, or leave out the second file and add `--remove-orphans`. There is
nothing to move across, since each store is filled again from Postgres. If something goes wrong, see
[TickStoreUnavailable](docs/runbook.md#tickstoreunavailable) in the runbook.

### Monitoring stack (Docker)

```bash
cd monitoring
docker compose up -d
```

| | |
|---|---|
| Grafana | http://localhost:3001 — `admin` / `admin`, anonymous viewing enabled |
| Dashboard | http://localhost:3001/d/stp-platform/stp-trading-platform |
| Order trace | opened from "Recent orders, traced" on the dashboard |
| Prometheus | http://localhost:9090 |
| Alertmanager | http://localhost:9094 (`ALERTMANAGER_PORT` to move it) |
| Trace intake | http://localhost:4318, OTLP/HTTP (`OTLP_HTTP_PORT` to move it) |

The datasource and dashboard are provisioned from files
(`monitoring/grafana/provisioning/`, `monitoring/grafana/dashboards/`), so the dashboard lives
in git and exists on first boot — no setup wizard, and edits to the JSON are picked up without
restarting the container. The stack only *observes* the backend; the backend runs on the host,
which is why Prometheus scrapes `host.docker.internal:4000` rather than a Compose service name.

Prometheus evaluates the rules in `monitoring/prometheus/alerts.yml` and Alertmanager groups what
fires. Alerts show in Grafana and Alertmanager and are sent nowhere by default. To send them to a
webhook, put its URL in `monitoring/alertmanager/webhook_url` (gitignored) and run
`docker compose restart alertmanager`. Each alert has a section in the [runbook](docs/runbook.md).

Anonymous access and the default `admin`/`admin` credentials are deliberate for a local sandbox
and should not be carried into a real deployment (see `workplan.md` §9). All ports are bound to
`127.0.0.1`, and Grafana's outbound calls (usage reporting, update checks, news feed, default plugin downloads) are turned
off, so the monitoring stack makes no requests to the internet once its images are pulled.

### Pipelines (Dagster)

`pipelines/` is a separate Dagster project that calls the backend's API to refresh daily bars, check
their quality and archive each day to Parquet. Copy `pipelines/.env.example` to `pipelines/.env`, set
`STP_API_KEY` to the backend's `API_KEY`, then:

```bash
cd pipelines
docker compose up -d --build     # UI: http://localhost:3005
```

Both schedules (weekdays, 20:30 New York) are **off** until you switch them on under **Automation**.
The daily close stays in the backend. More in [pipelines/README.md](pipelines/README.md).

### Tests

```bash
cd backend  && npm test          # Groq is mocked, no API key needed
cd frontend && npm run test      # run once
cd frontend && npm run test:watch
cd backend  && npm run lint      # oxlint
cd frontend && npm run lint
cd pipelines && uv run ruff check && uv run pytest
```

The rules for orders, settlement and the ledger are plain functions with unit tests
(`orders/preTradeRisk.js`, `pipeline/executionRules.js`, `pipeline/settlementRules.js`,
`books/booking.js`), so they are checked on every pull request. The SQL around them can only be checked against a real
database. Those suites run **locally, never in CI**, with one command that needs Docker; run it before
merging a change to SQL, orders or the ledger:

```bash
cd backend && npm run test:db                     # everything; takes about five minutes
cd backend && npm run test:db -- test/db/outbox   # or some of it
```

It starts a Postgres and a QuestDB of its own on free local ports, runs every suite in
`backend/test/db/` and the QuestDB ones in `backend/test/ticks/`, and removes those two containers
again, whether the tests pass or not. To use a Postgres you already run, set `TEST_DATABASE_URL`
(and `TEST_PG_CONTAINER` for the backup test, `TEST_QUESTDB_URL` for QuestDB). The tests create and drop databases, so
a URL for any other machine is refused.

The Kafka bus has a test against a real broker, skipped unless `TEST_KAFKA_BROKERS` is set. It uses
its own topics and deletes them afterwards:

```bash
cd backend && TEST_KAFKA_BROKERS=localhost:19092 npx vitest run --config vitest.db.config.js test/events/kafkaEventBus.broker.test.js
```

### CI

`.github/workflows/ci.yml` runs on every pull request, in three parallel jobs, and runs **unit tests and
lint only**: no job starts or contacts a database or any other service.
**Backend** and **frontend** run lint (oxlint) and unit tests on Node 22; **pipelines** runs ruff and
pytest on Python 3.12. The backend unit tests need no
`GROQ_API_KEY` and no network — Groq is mocked and DuckDB runs in-memory — so a test that
reaches for a real key or a real upstream fails the build rather than passing quietly. That is
enforced, not just intended: both suites load a setup file
(`backend/test/setup/noExternalNetwork.js`, `frontend/src/test/noExternalNetwork.js`) that
refuses any TCP connection to a host other than this machine, `fetch` included. CI has no
deploy, publish or release step, and its token is read-only (`permissions: contents: read`).

Backend coverage: DuckDB bar storage round-trip, the replay engine (step/rewind/jump-to-date,
including resimulating from a rewound point), the Groq agents (invalid JSON is retried and, if
it never resolves, surfaced as a typed `LlmValidationError`), the risk and compliance agents,
the indicator library (warm-up windows, EMA seeding, MACD alignment, zero-width Bollinger band,
ATR across a price gap), the signal generator, performance analytics (including divide-by-zero
guards and null-not-zero for undefined metrics), and the metrics layer (route-pattern
labelling, and `error` vs `validation_failed` for Groq failures).

Frontend coverage: UI components, the error boundary's catch/recover behavior, chart components
(empty-data, divide-by-zero and reference-baseline guards), the System Health page (keeps the
last good reading when a refresh fails), the Paper Trading / Analytics / Reporting pages, and
the API client's handling of network failures and non-2xx responses.

---

## Screenshots

### Paper Trading — bar-by-bar replay, with P&L and drawdown analytics

Historical bars are fetched into DuckDB and replayed one at a time; play, step, rewind, or jump
to a date and resimulate from there. Trades are marked on the price chart and tracked against an
equity curve, a cumulative P&L chart with a breakeven baseline, and an underwater drawdown
chart — alongside Sharpe, Sortino, volatility, win rate, profit factor and exposure.

![Paper Trading](./docs/screenshots/paper-trading.png)

### Risk & Compliance — deterministic risk rules + gen-AI compliance triage

Risk alerts come from deterministic rules run against a live session. Compliance patterns are
detected deterministically too; Groq only drafts the human-readable triage narrative, clearly
labelled `AI DRAFT` and always pending human review.

![Risk & Compliance](./docs/screenshots/risk-compliance.png)

### System Health — live service and trading metrics in the app

Renders `/api/metrics/summary`: uptime, request volume and error rate, latency, memory,
event-loop lag, traffic by route, ingestion and DuckDB query timing, per-agent Groq outcomes and
schema retries, risk/compliance counts, and a live table of replay sessions.

![System Health](./docs/screenshots/system-health.png)

### Grafana — the same metrics over time

The main dashboard has five rows: **paper trading performance** (cumulative P&L, drawdown
from peak, session equity, exposure and trade count, risk alerts); **alerts & order traces** (added
since this picture was taken); **service health** (request
rate by route, latency quantiles, memory, CPU, event-loop lag, DuckDB query time, per-agent Groq
latency and outcomes including schema retries); **replay engine** (replay latency by strategy
kind, active sessions and action rates, per-symbol return against Sharpe); and **market data,
signals & load** (bars ingested, Yahoo fetch latency by outcome, signals by direction, in-flight
requests). Stepping a replay in the UI moves the P&L panels live.

![Grafana dashboard](./docs/screenshots/grafana.png)

### Order trace — one order from request to settlement

Opened from "Recent orders, traced" on the dashboard: 168 steps, from the API call through the event
bus, five fills and their settlement.

![Order trace](./docs/screenshots/order-trace.png)

### Dagster — schedules, off by default

![Dagster schedules](./docs/screenshots/dagster-schedules.png)

### Technical Analytics — deterministic indicators and signals

![Technical Analytics](./docs/screenshots/analytics.png)

*AAPL has enough history for the 50/200 SMA cross; MSFT and TSLA (105 bars each) don't, so that
indicator is listed under "Not enough history" with the shortfall rather than emitted against a
shorter period.*

### Reporting & Charting — KPIs, exposure charts, and the research copilot

![Reporting & Charting](./docs/screenshots/reporting.png)

### Dashboard and Agent Activity

| | |
|---|---|
| ![Dashboard](./docs/screenshots/dashboard.png) | ![Agent Activity](./docs/screenshots/agent-activity.png) |

### Order Blotter and Portfolio

These pictures, and the Dashboard and Agent Activity ones above, predate the live pages.

| | |
|---|---|
| ![Order Blotter](./docs/screenshots/order-blotter.png) | ![Portfolio](./docs/screenshots/portfolio.png) |

---

## Status and known limitations

See `workplan.md` §10 for the original phased roadmap, and
**[docs/t0-production-roadmap.md](./docs/t0-production-roadmap.md)** for the current,
blunt gap list between what runs today and a production-ready T+0 pipeline. Functional end to end today: market data
ingestion and DuckDB storage, bar-by-bar replay and resimulation, performance analytics, the
strategy and copilot Groq agents, orders and the portfolio, rules-based risk evaluation with Groq-drafted compliance
triage, the indicator library and signal generation, and the full observability stack. The
Reporting charts and the Agent Activity roster are still sample data.

How the cost of trading is measured, and why QuestDB is an optional store for it:
**[docs/tick-store-roadmap.md](./docs/tick-store-roadmap.md)**.

- **Market data scope is deliberately keyless.** This is an educational project you run on
  your own machine, so every data source must work without an API key: US equities from
  synthetic data or Yahoo Finance, options and US Treasuries model-priced from equity bars and
  the US Treasury yield curve, and FX as ECB reference rates for reporting only. Corporate and
  municipal bonds are out of scope. Today Yahoo prices and model-priced options are implemented; the rest is
  planned — see the
  [data sources section of the roadmap](./docs/t0-production-roadmap.md#market-data-sources-and-instrument-scope).

- **Orders run straight through to settlement.** `POST /api/orders` validates an
  order, runs it through pre-trade risk (buying power net of working buys and margin, no short
  selling of shares, concentration across all holdings, a limit price no more than 10% through the
  market, or 50% for options, a price at most one session behind, and at most `MAX_ORDER_VALUE` per order; an order that only reduces a position is not stopped by concentration) and records
  `NEW → PENDING_RISK → WORKING` or `REJECTED` in `order_events` and the outbox, in one
  transaction. Retries are idempotent (`Idempotency-Key`, or the account's `clientOrderId`).
  `GET /api/orders`, `/api/orders/:id`, `/api/orders/:id/events` and `/api/orders/:id/cost` read it back, and
  `GET /api/events/stream` pushes each lifecycle event as Server-Sent Events, which the Order
  Blotter page uses to update live (it reads the stream with `fetch`, so it sends the API key
  like every other call). The
  pipeline (`backend/src/pipeline/`) then fills working orders at a simulated venue, allocates
  the fills, posts each to the double-entry journal at T+0, updates positions, and moves the
  order to `SETTLED`. Postgres is the work queue and events are only wake-ups: a sweep every
  5 seconds picks up anything a crash or a lost message left behind, and limit orders waiting
  for their price. Buys fill from the ask and sells from the bid, plus market impact
  that grows with the order. **The quotes are synthetic**: no free source publishes real ones, so a
  seeded model builds them around the last bar's close, wider for volatile or thinly traded symbols.
  A limit order rests until the last price reaches its limit, and never fills through it. Each fill
  stores its quote, and each order its `arrivalPrice`, the midpoint when it was accepted.
  `GET /api/orders/:id/cost`, and the Order Blotter when you select a filled order, give the cost in basis
  points against the arrival price, the midpoint at each fill, and VWAP. VWAP is an estimate, (high + low +
  close) / 3 of the bar each fill traded on: with daily bars it mostly shows how far the close, which fills
  are priced from, was from the day's average. A large order fills in
  parts, each limited to `FILL_PARTICIPATION_PCT` of the bar's volume. `IOC` cancels what does not
  fill at once, `FOK` fills whole or not at all, and `DAY` orders expire at the exchange close.
  Orders wait while their market is closed: shares and options trade 09:30 to 16:00 New York time,
  futures and currencies nearly around the clock on weekdays, crypto always (`MARKET_HOURS=false` turns this off).
  `POST /api/trading/halt`, or **Stop all trading** on the Order Blotter, is the kill switch: it cancels
  every open order and refuses new ones until `POST /api/trading/resume`.
  `POST /api/orders/preview`, or **Preview** on the ticket, runs the same checks without placing anything and
  gives the likely cost, fees, buying power held and resulting position. An order with the same terms as
  one from the last five minutes is refused with 409 `possible_duplicate` until it is sent again with
  `allowDuplicate: true` (**Send it anyway**). More than `MAX_ORDERS_PER_MINUTE` get a 429 and are not
  recorded. Changing an order does not count towards that. `/api/trading/restrictions` is the
  restricted list: in those symbols, and in contracts on them, orders may only reduce a position. Orders
  already open are left alone, so cancel them if you want them gone.
  `GET /api/orders` filters by symbol, side, status and New York day, and `/api/orders/export.csv` downloads what
  matches, up to 50,000 orders.
  `POST /api/orders/:id/cancel` cancels what is unfilled; `PATCH /api/orders/:id` changes quantity
  or limit price after the same risk checks. A fill the
  account cannot deliver on raises a break; approve it, fix the cause, then
  `POST /api/ops/breaks/:id/retry`. Orders need Postgres and answer 503 without it; a
  fresh install has one account, `PAPER-001`, funded by `PAPER_STARTING_CASH`. Everything else runs with or without
  `DATABASE_URL` set.

- **Portfolio.** `GET /api/accounts/:id` gives value, cash, margin, positions and P&L split into
  realised, unrealised, dividends and fees; `/performance` gives time- and money-weighted returns
  against a benchmark; `/transfers`, `/lots`, `/gains?year=`, `/corporate-actions` and
  `/reconciliations` do what they say. `PATCH /api/accounts/:id` chooses T+0 or T+1.
  The daily close (`POST /api/ops/daily-runs`, or automatic) refreshes prices, checks them for gaps and
  spikes, applies splits and dividends, settles expired contracts, stores a snapshot and reconciles
  positions, lots and cash. A snapshot is measured from the live books, so once an account has traded,
  moved cash, had a split or dividend, or been priced on a later day, running the close again keeps the
  snapshot it has. A day on which it never ran, or ran only after that, has no snapshot; the run's
  `snapshotsSkipped` and the dashboard say so.
- **Derivatives are simplified.** Options are priced as European with Black-Scholes, on historical
  volatility unless the contract sets one. Every contract settles in cash: there is no exercise or
  delivery. Futures, forwards and CFDs are marked once a day, and there are no margin calls. US
  dollars only.
- **The gains report is an estimate, not tax advice.** Wash sales are matched on the same symbol
  only, not on "substantially identical" ones, and gains on futures, forwards and CFDs are one total
  without the 60/40 split US futures normally get.
- Replay sessions live in the backend process: they don't survive a restart or work across
  multiple instances. Settlement runs are stored in Postgres, and only without it are they held
  the same way. The in-memory stores are bounded by a TTL
  and an entry cap (`SESSION_TTL_MS`/`MAX_SESSIONS`,
  `SETTLEMENT_RUN_TTL_MS`/`MAX_SETTLEMENT_RUNS`) and evict least-recently-used, so an idle
  session or an old run can disappear; `DELETE /api/simulation/:id` and
  `DELETE /api/settlement/:runId` release one immediately. A dropped settlement run is
  recoverable — the procedure is deterministic, so re-posting the same request reproduces it.
- The Prometheus trading gauges are labelled by symbol only, so two concurrent sessions on the
  same symbol overwrite each other's values.
