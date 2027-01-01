import { applyCorporateActions } from '../books/corporateActions.js'
import { expireContracts, markContracts } from '../books/contracts.js'
import { reconcileAccounts } from '../books/reconcile.js'
import { takeSnapshots } from '../books/snapshots.js'
import { ingest } from '../data/ingest.js'
import { listCachedSymbols, loadBars } from '../data/marketData.js'
import { checkBars } from '../data/quality.js'
import { logger as defaultLogger } from '../lib/logger.js'
import { httpError } from '../middleware/errors.js'
import { settleExecution } from '../pipeline/settleExecution.js'
import { CLOSE_DELAY_MS, isoDate, lastClosedSession } from '../posttrade/calendar.js'

const MAX_ATTEMPTS = 5
const RETRY_AFTER = '15 minutes'
/** A run still going after this long belongs to a process that died. */
const ABANDONED_AFTER = '30 minutes'
/** A new symbol's first download reaches back this far. Later ones start a week before the last bar. */
const FIRST_FETCH_DAYS = 730
const OVERLAP_DAYS = 7
const DAY_MS = 86_400_000
const DOWNLOADS_AT_ONCE = 4

/**
 * Close the books on one business day: refresh prices, apply splits and dividends, mark and
 * expire contracts, settle what is due, then record what each account is worth and reconcile it.
 * An account that has moved on since that day is not recorded, and the result says so.
 *
 * Every step can be repeated, so a run that failed half way is simply run again.
 *
 * @param {object} deps
 * @param {boolean} [options.acceptStale] carry on when a price the accounts need could not be refreshed
 */
export async function closeDay(deps, asOf, { acceptStale = false } = {}) {
  const { pg, quotes } = deps
  const refresh = await refreshPrices(deps, asOf)
  const missing = refresh.failed.filter((f) => f.needed)
  if (missing.length > 0 && !acceptStale) {
    throw new Error(`No ${asOf} price for ${missing.map((f) => f.symbol).join(', ')}, which accounts hold`)
  }

  const corporateActions = await applyCorporateActions(deps)
  // Expiry first: an expired contract settles at its own final price, not at a later mark.
  const expiry = await expireContracts(deps, asOf)
  const accounts = await pg.query('SELECT id FROM accounts ORDER BY id')
  let variationCents = 0
  for (const { id } of accounts) {
    const held = await pg.query('SELECT symbol FROM positions WHERE account_id = $1 AND quantity <> 0', [id])
    variationCents += await markContracts(pg, await quotes.get(held.map((h) => h.symbol)), id)
  }
  const due = await pg.query(`SELECT execution_id AS id FROM settlements WHERE status = 'PENDING' AND settle_on <= $1`, [asOf])
  for (const { id } of due) await settleExecution(deps, id)

  const snapshots = await takeSnapshots(deps, asOf)
  const reconciliation = await reconcileAccounts(pg, asOf)
  return {
    refreshed: refresh.refreshed,
    notRefreshed: refresh.failed.map(({ symbol, reason }) => ({ symbol, reason })),
    corporateActions, expired: expiry.expired, awaitingExpiry: expiry.waiting,
    variation: variationCents / 100, settled: due.length,
    snapshots: snapshots.taken, snapshotsSkipped: snapshots.skipped,
    unreconciled: reconciliation.filter((r) => !r.reconciled).map((r) => r.accountId),
    dataIssues: refresh.issues,
  }
}

/** Bring every symbol with daily bars, or needed by an instrument, up to the end of `asOf`. */
async function refreshPrices(deps, asOf) {
  const { pg, db, benchmark, logger = defaultLogger } = deps
  const cached = new Map((await listCachedSymbols(db, { interval: '1d' })).map((s) => [s.symbol, new Date(s.end)]))
  const priced = await pg.query(
    `SELECT i.price_symbol AS symbol, bool_or(EXISTS (SELECT 1 FROM positions p WHERE p.symbol = i.symbol AND p.quantity <> 0)) AS needed
       FROM instruments i WHERE i.status = 'ACTIVE' GROUP BY i.price_symbol`,
  )
  const needed = new Set(priced.filter((p) => p.needed).map((p) => p.symbol))
  const symbols = [...new Set([...cached.keys(), ...priced.map((p) => p.symbol), ...(benchmark ? [benchmark] : [])])].sort()
  const endOfDay = new Date(Date.parse(asOf) + DAY_MS)

  const refreshed = []
  const failed = []
  const issues = []
  const queue = [...symbols]
  const worker = async () => {
    for (let symbol = queue.shift(); symbol; symbol = queue.shift()) {
      const last = cached.get(symbol)
      const from = last ? Math.min(last.getTime(), Date.parse(asOf)) - OVERLAP_DAYS * DAY_MS : endOfDay.getTime() - FIRST_FETCH_DAYS * DAY_MS
      try {
        await ingest(deps, symbol, { period1: new Date(from), period2: endOfDay })
        refreshed.push(symbol)
      } catch (err) {
        logger.warn('daily refresh could not download a symbol', { symbol, err })
        failed.push({ symbol, needed: needed.has(symbol), reason: 'download failed' })
        continue
      }
      const bars = await loadBars(db, symbol, { limit: 30 })
      const found = checkBars(symbol, bars, { now: new Date(asOf) })
      issues.push(...found.map(({ check, severity, date, message }) => ({ symbol, check, severity, date, message })))
      // The provider can answer before it has the day's bar. Weekends and foreign holidays differ, so allow a few days there.
      const age = (Date.parse(asOf) - Date.parse(isoDate(bars.at(-1).ts))) / DAY_MS
      if (age > (/[.=]/.test(symbol) ? 4 : 0)) failed.push({ symbol, needed: needed.has(symbol), reason: `latest bar is ${isoDate(bars.at(-1).ts)}` })
    }
  }
  await Promise.all(Array.from({ length: DOWNLOADS_AT_ONCE }, worker))
  return { refreshed: refreshed.sort(), failed, issues }
}

/**
 * Run the daily close for the last finished session, if nobody has.
 *
 * The `daily_runs` row is the claim: of several instances only one gets it, a failed day is tried
 * again up to five times, and one left running by a crash is taken over.
 *
 * @param {object} deps `{ pg, db, quotes, benchmark, fetchData?, now?, logger? }`
 * @param {{ again?: boolean }} [options] run even if the day is done or out of attempts
 * @returns {Promise<object|null>} the run, or null when there was nothing to do
 */
export async function runDailyClose(deps, { again = false } = {}) {
  const { pg, now = () => new Date(), logger = defaultLogger } = deps
  const asOf = lastClosedSession(now(), CLOSE_DELAY_MS)
  const [claim] = await pg.query(
    `INSERT INTO daily_runs (business_date, status) VALUES ($1, 'RUNNING')
     ON CONFLICT (business_date) DO UPDATE
       SET status = 'RUNNING', attempts = daily_runs.attempts + 1, started_at = now(), finished_at = NULL, result = NULL
     WHERE (daily_runs.status = 'RUNNING' AND daily_runs.started_at < now() - $2::interval)
        OR (daily_runs.status = 'FAILED' AND daily_runs.attempts < $3 AND daily_runs.finished_at < now() - $4::interval)
        OR ($5 AND daily_runs.status <> 'RUNNING')
     RETURNING attempts`,
    [asOf, ABANDONED_AFTER, MAX_ATTEMPTS, RETRY_AFTER, again],
  )
  if (!claim) return null
  let status = 'COMPLETED'
  let result
  try {
    result = await closeDay(deps, asOf, { acceptStale: claim.attempts >= MAX_ATTEMPTS })
  } catch (err) {
    status = 'FAILED'
    result = { error: err.message }
    logger.error('daily close failed', { err, asOf, attempt: claim.attempts })
  }
  const [row] = await pg.query(
    `UPDATE daily_runs SET status = $1, result = $2, finished_at = now() WHERE business_date = $3 RETURNING ${RUN_COLUMNS}`,
    [status, JSON.stringify(result), asOf],
  )
  logger.info('daily close finished', { asOf, status })
  return toRun(row)
}

const RUN_COLUMNS = 'business_date::text AS business_date, status, attempts, result, started_at, finished_at'
const toRun = (r) => ({
  date: r.business_date, status: r.status, attempts: r.attempts, result: r.result,
  startedAt: r.started_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null,
})

export async function listDailyRuns(pg) {
  return (await pg.query(`SELECT ${RUN_COLUMNS} FROM daily_runs ORDER BY business_date DESC LIMIT 30`)).map(toRun)
}

/** Runs the daily close on its own once each session is over, and catches up after a restart. */
export class DailyScheduler {
  constructor(deps, { everyMs = 5 * 60_000 } = {}) {
    this.deps = deps
    this.everyMs = everyMs
    this.timer = null
    this.current = null
    this.running = false
  }

  start() {
    this.running = true
    this._schedule(0)
  }

  _schedule(delay) {
    if (!this.running) return
    this.timer = setTimeout(async () => {
      try {
        await this._run({})
      } catch (err) {
        ;(this.deps.logger ?? defaultLogger).error('daily close could not start', { err })
      }
      this._schedule(this.everyMs)
    }, delay)
    this.timer.unref?.()
  }

  _run(options) {
    this.current = runDailyClose(this.deps, options).finally(() => { this.current = null })
    return this.current
  }

  /** Run now, whatever has already been done today. */
  async runNow() {
    const run = await this._run({ again: true })
    if (!run) throw httpError(409, 'The daily close is already running', { kind: 'already_running' })
    return run
  }

  async stop() {
    this.running = false
    clearTimeout(this.timer)
    await this.current?.catch(() => {})
  }
}
