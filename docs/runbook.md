# Runbook

One section per alert in `monitoring/prometheus/alerts.yml`, plus two for failures
that no alert covers: StoreUnavailable and TickStoreUnavailable. Each answers the same three
questions in the same order, because that is the order the person paged actually needs them:
**what is happening**, **how to confirm it**, **what to do**. [Restoring a backup](#restoring-a-backup)
is a procedure rather than an alert.

The rule for this file: if an alert fires and the responder still has to think from first
principles, the section is wrong and should be rewritten after the incident.

Firing alerts are listed in three places: the "Firing alerts" panel of the Grafana dashboard
(http://localhost:3001/d/stp-platform), Alertmanager (http://localhost:9094), where they can be
silenced, and Prometheus (http://localhost:9090/alerts), which also shows the rules that are close
to firing. None of them is sent anywhere unless `monitoring/alertmanager/webhook_url` exists; the
comment at the top of `monitoring/alertmanager/alertmanager.yml` says how.

While BackendDown fires, Alertmanager holds back HighErrorRate, SlowRequests and LlmFailureRate:
they look back over several minutes, so they can go on firing for requests from before it died.

> This is a single-instance, simulated platform. Where a step below would be "fail over to
> the other region" in a real deployment, it says so plainly rather than pretending.

---

## Shared first steps

Every investigation starts the same way:

```bash
# Is the process up and answering, and are its databases reachable?
curl -s localhost:4000/api/health   # liveness  — the process
curl -s localhost:4000/api/ready    # readiness — the process AND both stores

# A 503 from /api/ready names the store that failed:
#   {"ok":false,"status":"database_unavailable","store":"postgres"}  → §StoreUnavailable
#   {"ok":false,"status":"draining"}                                 → it is shutting down

# What has it been doing? Logs are JSON lines; every request has a requestId.
docker logs stp-backend --since 15m | jq 'select(.level == "error")'

# Narrow to one request the user complained about:
docker logs stp-backend | jq 'select(.requestId == "<id from the error response>")'
```

A 5xx response body carries the `requestId`. Ask for it first — it turns a vague report into
an exact log line.

---

## BackendDown

**What is happening.** Prometheus cannot scrape `/metrics`.

**Confirm.** Check the `prometheus` job in the same dashboard. If *it* is also down, the
scraper is broken and the backend may be fine. If only the backend target is down, hit
`/api/health` directly — a healthy answer means the scrape target is misconfigured (the
port moved) rather than the service being dead.

**Do.**
1. `docker compose ps` — is the container running or restarting?
2. `docker logs stp-backend --tail 100` — a config failure exits **78** with every problem
   listed; that is a bad environment, not a crash. Fix and restart.
3. Exit code 1 with `uncaught exception` or `unhandled rejection` in the last lines: the
   process replaced itself deliberately. Capture the stack before restarting.
4. Port moved: update `monitoring/prometheus/prometheus.yml` and
   `curl -X POST localhost:9090/-/reload`.

## StoreUnavailable

**No alert rule fires for this yet** — it is here because `/api/ready` can report it and the
shared first steps point at it. Wiring an alert on the readiness probe is outstanding work.

**What is happening.** The process is alive but reports 503 `database_unavailable`. The `store`
field says which: `duckdb` (every analytics and replay route will 500) or `postgres` (the order
routes will; everything else is fine).

**Confirm.** `stp_pg_pool_connections{state="total"}` at zero with errors in the log means the
pool cannot reach the server at all — a different problem from a pool that is full, which
shows as a nonzero total plus a climbing `stp_pg_pool_waiting`.

**Do.**
1. `docker compose ps postgres` and `docker logs stp-postgres --tail 50`. A container that is
   restarting is the whole story.
2. `docker exec stp-postgres pg_isready -U stp -d stp` — the same check compose's healthcheck
   runs. The `-d` matters: bare `pg_isready` returns true during the initdb restart.
3. Migration failure at boot looks different — the process exits before listening and the log
   names the file. A checksum error means an already-applied migration was edited; the fix is
   to restore that file and add a new migration, never to edit it back into agreement.
4. `store: "duckdb"`: almost always a second process holding the file's exclusive lock. See
   *Running on a different port* in the README.

## Restoring a backup

**When.** Postgres has lost or damaged data: the volume is gone, or something changed rows it should not
have. If it is only unreachable, see StoreUnavailable; nothing needs restoring.

**Know first.** Everything after the backup is lost, so check the time in its file name. A restore writes
to a new database and leaves the old one as it is, so it can be tried, and undone, without risk.

**Do.** With Docker Compose, from `backend/`. Everything else is the same with `--container stp-pg`:
1. Stop the backend, so nothing is added to the old database: `docker stop stp-backend`.
2. The volume is gone or Postgres does not start: get an empty Postgres running first, with
   `docker compose up -d postgres`.
3. Restore the newest backup into a new database. It compares every table with what was backed up, and removes
   the new database again if anything differs:
   ```bash
   DATABASE_URL=postgres://stp:$POSTGRES_PASSWORD@localhost:5432/stp \
     npm run restore -- data/backups/<newest>.dump --to stp_restored --container stp-postgres
   ```
4. Start the stack with `POSTGRES_DB=stp_restored` beside the other variables, now and from then on. With
   `npm run dev`, change the name at the end of `DATABASE_URL` instead.
5. Open the Portfolio page and run the daily close. It reconciles positions, lots and cash, and raises a
   break if they disagree.

**If it fails.** `The restored data is not what was backed up` or `pg_restore failed`: that file is damaged, so
use the one before it. `pg_restore: unsupported version`: the tools are older than the ones that made the
backup, so use `--container`.

**Afterwards.** Orders open at the time of the backup are open again: cancel any you no longer want. With
Kafka, events published since the backup are still on the topics, but Postgres decides what happens, so they do
nothing. Drop the old database once you are sure. A backup interrupted half-way can leave a database called
`stp_restore_check_…`, which can be dropped at any time.

## TickStoreUnavailable

**No alert rule fires for this**, on purpose: nothing about an order depends on it. The exception is
HighErrorRate, if enough people are looking at costs while it is down.

**What is happening.** The cost panel on the Order Blotter says costs are unavailable, and
`/api/orders/{id}/cost` answers 503. Orders still fill and settle, and `/api/ready` stays 200, because the
tick store holds only copies of what is in Postgres. A cost marked `pending` is not this: its
fills are still being copied, which takes a minute at most.

**Confirm.** Open the order's costs once more, then read why from the log. The second command shows whether
fills are failing to copy too, which is retried every minute; for a suspended table (step 4) they are not:
```bash
docker logs stp-backend --since 15m | jq 'select(.err.cause and (.path // "" | endswith("/cost"))) | .err.cause.message'
docker logs stp-backend --since 15m | jq 'select(.msg | startswith("tick store not updated")) | .err.message'
```
`TICK_STORE` says which store it is. With `duckdb`, the default, it is the same file as the bars: see
StoreUnavailable. The rest of this section is for `questdb`.

**Do.**
1. `docker ps -a --filter name=stp-questdb`. Stopped: `docker start stp-questdb`. Do not use `docker compose
   up` without `-f docker-compose.questdb.yml`: that switches the backend back to DuckDB.
2. Running, but only just started: it can need half a minute. `docker logs stp-questdb` says
   `pg-server listening` once it takes connections. Its own health port answers sooner, so is no guide.
3. `invalid username/password` in the backend log: the password in `QUESTDB_URL` is not the
   `QDB_PG_PASSWORD` QuestDB was started with.
4. Running, but the reason is `table is suspended`: QuestDB stops applying writes to a table
   after an error such as a full disk. Ask it why, fix that,
   and resume the table named. `QUESTDB_PASSWORD` is the one it was started with:
   ```bash
   docker exec stp-postgres psql "postgres://stp:$QUESTDB_PASSWORD@questdb:8812/qdb" \
     -c "SELECT name, suspended, errorMessage FROM wal_tables()"
   # and then, in place of the SELECT:  ALTER TABLE tick_fills RESUME WAL
   ```
5. If its data is damaged, drop `tick_quotes` and `tick_fills` the same way and restart the backend. Nothing
   is lost: a start copies every fill from Postgres again. Only a start does, so do not skip it.

**Afterwards.** Nothing to do. The backend connects again by itself, and within a minute has copied the fills
it missed.

## HighErrorRate

**What is happening.** More than 5% of requests are 5xx over five minutes.

**Confirm.** Group by route: `sum by (route) (rate(stp_http_requests_total{status=~"5.."}[5m]))`.
One route failing is a bug in that route; every route failing is the database or the process.

**Do.**
1. Check `/api/ready`. `database_unavailable` means the DuckDB handle is broken — restart the
   container; the file recovers its WAL on open.
2. Pull the error lines: `docker logs stp-backend --since 15m | jq 'select(.level=="error")'`.
   The real error is logged in full even though callers only see `Internal server error`.
3. If it is one route and one symbol, suspect the bar data for that symbol rather than the
   route — mixed bar sizes for a symbol are a known trap (see the README's limitations).

## SlowRequests

**What is happening.** p95 above 2s on a non-LLM route.

**Confirm.** `stp_duckdb_query_duration_seconds` — if DuckDB is slow, the API is downstream of
the real problem. `stp_pg_query_duration_seconds` is the same check for the order side, but
read it next to `stp_pg_pool_waiting`: slow queries and an exhausted pool look identical from
the API and have opposite fixes — the first is a query to tune, the second is a leaked
connection or a `PG_POOL_MAX` that is too small.
`stp_strategy_replay_duration_seconds` — a long replay is CPU-bound and blocks the event loop.

**Do.**
1. A replay over a long intraday range is genuinely expensive. Confirm the range before
   treating it as a fault.
2. Check `stp_http_requests_in_flight`: a rising, non-returning count means requests are
   piling up behind something synchronous, not just running slowly.
3. Nothing here is horizontally scalable today — the DuckDB file takes an exclusive lock, so a
   second instance cannot share it. Reducing load is the only lever until Phase 1 lands.

## EventLoopBlocked

**What is happening.** Event-loop lag p99 over 500ms for five minutes. Node is
single-threaded, so this starves *everything*, including the health probe.

**Confirm.** Correlate with `stp_strategy_replay_duration_seconds` and
`stp_simulation_sessions_active`.

**Do.**
1. Usually many concurrent replays. `stp_simulation_sessions_active` shows how many;
   `DELETE /api/simulation/:id` releases one immediately.
2. If lag is high with no sessions, take a CPU profile before restarting — a restart destroys
   the evidence and the cause will return.

## LlmFailureRate

**What is happening.** Over a quarter of Groq calls are failing.

**Confirm.** Split by outcome: `sum by (outcome) (rate(stp_llm_requests_total[10m]))`.
- `timeout` → upstream slowness or a network problem.
- `validation_failed` → the model stopped producing the schema we require.
- `error` → everything else, usually auth or rate limiting.

**Do.**
1. `timeout`: check Groq's status. `LLM_REQUEST_TIMEOUT_MS` and `LLM_DEADLINE_MS` bound the
   damage; raising them trades user-facing latency for success rate, so decide deliberately.
2. `validation_failed`: check whether `GROQ_MODEL` changed. A model swap is the usual cause;
   the retry loop already feeds validation errors back once before giving up.
3. `error` with 401/403 in the logs: the key is wrong or revoked.
4. These routes are rate-limited to 20/key/minute, so a failure spike cannot become a
   runaway bill — but confirm spend anyway if the failures are timeouts, since a timed-out
   request may still have been charged.

## SettlementBooksOutOfBalance

**What is happening.** `stp_settlement_books_in_balance == 0`: debits and credits disagree on
the last settlement run.

**This is the serious one.** It is a correctness failure in the ledger, not a data-quality
issue. Nothing from that run should be trusted, published, or sent to a counterparty until it
is explained.

**Confirm.**
```bash
curl -s -H "X-API-Key: $API_KEY" localhost:4000/api/settlement/<runId>/ledger | jq .trialBalance
```

**Do.**
1. The procedure is deterministic — same fills in, same journal out. Re-post the identical
   request; an identical imbalance confirms a code path rather than a transient.
2. Find the trade: the trial balance names the accounts that disagree, and `money.js` works in
   integer cents specifically so rounding cannot be the cause. If it appears to be rounding,
   something is converting to float somewhere and that is the bug.
3. Do not "fix" the report. Fix the ledger, add the case to `test/ledger.test.js`, re-run.

## SettlementUnreconciled

**What is happening.** Our positions and the custodian statement disagree.

**Confirm.** `GET /api/settlement/<runId>/breaks` lists each break with its reason.

**Do.**
1. Breaks are expected while trades are in flight; the alert exists so an unexplained one
   cannot sit unnoticed, not because every break is an incident.
2. Group by security and counterparty first — one bad static-data entry produces many breaks
   that look independent.
3. A break that survives a re-run of the same inputs is real. Escalate rather than clearing.

## StraightThroughRateLow

**What is happening.** Under 80% of captured fills reached SETTLED with no human touchpoint.

**Confirm.** The run's stage report shows where fills dropped out — enrichment, matching,
settlement or reconciliation.

**Do.**
1. Enrichment: usually missing static data for a new symbol (`posttrade/staticData.js`).
2. Matching: counterparty confirms disagreeing on economics — check whether one counterparty
   accounts for all of them.
3. Settlement: insufficient position or cash. On a T+0 timeline this is the one that costs
   money, so treat it as urgent rather than a report-quality issue.

## SettlementFailsSpike

**What is happening.** More than five fails in an hour.

**Do.**
1. Group by counterparty and security before treating them as separate incidents — a spike is
   almost always one cause.
2. Check the fails policy in `posttrade/settlement.js` is still what you intend.
3. Under T+0, a fail cannot be left to the next batch. Anything unexplained after the first
   pass is escalated, not requeued.

## OutboxBacklog

**What is happening.** Events have been committed to `outbox_events` but not published to the
event bus for over a minute. Requests still succeed, so nothing else looks wrong: the database
is ahead of every consumer, including the live blotter.

**Confirm.**
```bash
docker exec stp-postgres psql -U stp -d stp -c \
  "SELECT status, count(*), min(created_at) FROM outbox_events GROUP BY status"
docker logs stp-backend --since 15m | jq 'select(.msg == "outbox event not published")'
docker exec stp-kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe
```

**Do.**
1. If Kafka is unhealthy or stopped, bring it back (`docker compose up -d kafka`). The
   relay retries on its own; the backlog drains without a restart.
2. If the broker is healthy but nothing publishes, check the backend log for
   `outbox relay sweep failed` — a database error stops the sweep, not just one row.
3. Delivery is at-least-once, so a backlog that drains will not lose events. It can deliver
   one twice; consumers dedupe on the envelope `id`.

## OutboxEventsFailed

**What is happening.** At least one outbox row failed to publish five times and is now
`FAILED`. The relay no longer retries it, so no consumer will see that event.

**Confirm.**
```bash
docker exec stp-postgres psql -U stp -d stp -c \
  "SELECT id, topic, aggregate_id, retry_count, last_error, created_at
     FROM outbox_events WHERE status = 'FAILED' ORDER BY created_at"
```

**Do.**
1. Read `last_error`. A payload the broker rejects (too large, a topic that cannot be created)
   will fail again; fix the cause first.
2. Once the cause is fixed, requeue — the relay publishes it on its next sweep:
   ```sql
   UPDATE outbox_events SET status = 'PENDING', retry_count = 0, last_error = NULL
    WHERE status = 'FAILED';
   ```
3. Never delete a FAILED row to clear the alert: it is the only record that a consumer is
   missing an event.

## PipelineErrors

**What is happening.** Filling an order (`stage="execution"`), settling a fill
(`stage="settlement"`) or the sweep that finds them (`stage="sweep"`) keeps throwing. Each step is
one transaction, so nothing is half done, but the order is not moving either.

**Confirm.** The log line `pipeline step failed; the next sweep retries it` carries the `id` and
the error. What is waiting:
```sql
SELECT id, symbol, status, created_at FROM orders WHERE status IN ('WORKING', 'FILLED');
```

**Do.** Fix the cause named in the error; the next sweep picks the work up by itself. Do not edit
`settlements` or the journal by hand. A `WORKING` limit order with no error is not stuck: it is
waiting for its price.

## MonitoringTargetDown

**What is happening.** Prometheus cannot reach the collector, Tempo or Alertmanager (the `job`
label says which). Orders are not affected. What stops working:
- `otel-collector` → new traces are lost.
- `tempo` → traces cannot be looked up, and new ones are lost after two minutes of retries.
- `alertmanager` → nothing is grouped or delivered. This alert then shows only in Grafana and
  Prometheus.

**Confirm.** From `monitoring/`: `docker compose ps -a` and `docker compose logs <job> --tail 50`.

**Do.**
1. Stopped: `docker compose up -d <job>`.
2. Restarting over and over: the last log lines name the setting it rejects, usually after an
   edit to its file under `monitoring/`.
3. `docker inspect --format '{{.State.OOMKilled}}' stp-otel-collector` says `true`: it was given
   more spans than `memory_limiter` could refuse in time. Raise `mem_limit` in
   `docker-compose.yml` and `limit_mib` in `otel-collector/config.yaml` together.

## TraceExportFailing

**What is happening.** The collector receives traces but could not hand some of them to Tempo, and
has given up on those. They are gone; the orders they describe are fine.

**Confirm.** From `monitoring/`: `docker compose logs otel-collector --tail 50` shows the reason
Tempo gave, or that it could not be reached.

**Do.**
1. Tempo is down: see MonitoringTargetDown. The alert clears by itself ten minutes after the last
   loss.
2. Tempo is up but refuses: read `docker compose logs tempo --tail 50`. A full disk is the usual
   cause; `docker system df -v` shows the size of `tempo-data`, and `block_retention` in
   `tempo/tempo.yaml` limits it. "no jobs found" lines there are normal.

## AlertDeliveryFailing

**What is happening.** Alertmanager cannot deliver to the webhook. Whoever relies on it is not
hearing about any alert, so check the other alerts first.

**Confirm.** From `monitoring/`: `docker compose logs alertmanager --tail 50` has the response or
connection error for each attempt.

**Do.**
1. 401, 403 or 404: the URL in `alertmanager/webhook_url` is wrong or was revoked. Replace it and
   `docker compose restart alertmanager`.
2. Connection refused or a timeout: the receiver is down. Inside a container `localhost` is the
   container itself; a receiver on this machine is `http://host.docker.internal:<port>`.
3. To stop delivering, delete the file and restart Alertmanager.
