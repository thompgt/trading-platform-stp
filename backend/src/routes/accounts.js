import { Router } from 'express'
import { listApplied } from '../books/corporateActions.js'
import { listTransfers, transferCash } from '../books/funding.js'
import { gainsReport } from '../books/gains.js'
import { listReconciliations } from '../books/reconcile.js'
import { benchmarkGrowth, computeReturns } from '../books/returns.js'
import { accountSummary, listSnapshots } from '../books/snapshots.js'
import { loadTotalReturnBars } from '../data/marketData.js'
import { httpError } from '../middleware/errors.js'
import { validate } from '../middleware/validate.js'
import { marketDate } from '../posttrade/calendar.js'
import { accountSettingsBody, gainsQuery, lotsQuery, performanceQuery, transferBody } from '../schemas/requests.js'

/**
 * `/api/accounts`: what each account holds, is worth and has earned.
 *
 * @param {object} deps
 * @param {object|null} deps.pg without it every route 503s
 * @param {object} deps.db DuckDB, for the benchmark's prices
 * @param {object|null} deps.quotes
 * @param {string} [deps.benchmark] symbol to compare with when none is asked for
 */
export function accountsRouter({ pg = null, db = null, quotes = null, benchmark = 'SPY' } = {}) {
  const router = Router()
  /** An async handler whose errors reach the error middleware. */
  const handle = (fn) => async (req, res, next) => {
    try {
      res.json(await fn(req, res))
    } catch (err) {
      next(err)
    }
  }

  router.use((req, res, next) =>
    pg ? next() : res.status(503).json({ error: 'Accounts need Postgres: set DATABASE_URL and restart the backend', kind: 'unavailable' }),
  )
  router.param('id', async (req, res, next, id) => {
    try {
      const row = await pg.one('SELECT id, name, settlement_days FROM accounts WHERE id = $1', [id])
      if (!row) throw httpError(404, `Unknown account ${id}`, { kind: 'not_found' })
      req.account = toAccount(row)
      next()
    } catch (err) {
      next(err)
    }
  })

  router.get('/', handle(async () => ({
    accounts: (await pg.query('SELECT id, name, settlement_days FROM accounts ORDER BY id')).map(toAccount),
  })))

  router.get('/:id', handle(async (req) => {
    const { current: _current, today: _today, ...summary } = await accountSummary({ pg, quotes }, req.account.id)
    return { account: req.account, ...summary }
  }))

  router.patch('/:id', validate(accountSettingsBody), handle(async (req) => {
    const row = await pg.one('UPDATE accounts SET settlement_days = $1 WHERE id = $2 RETURNING id, name, settlement_days', [
      req.body.settlementDays, req.account.id,
    ])
    return { account: toAccount(row) }
  }))

  router.get('/:id/performance', validate(performanceQuery, 'query'), handle(async (req) => {
    const { from, benchmark: symbol = benchmark } = req.validatedQuery
    const [snapshots, { current, today }, opening] = await Promise.all([
      listSnapshots(pg, req.account.id),
      accountSummary({ pg, quotes }, req.account.id),
      listTransfers(pg, req.account.id),
    ])
    // Today is measured live; a snapshot already taken today gives way to it.
    const series = [...snapshots.filter((s) => s.date < today), { ...current, date: today }]
    const before = from ? series.filter((s) => s.date < from).at(-1) : null
    const opened = opening.length > 0 ? marketDate(new Date(opening.at(-1).at)) : series[0].date
    const start = before ?? { date: opened, equityCents: 0, netDepositsCents: 0 }
    const { points, days, ...returns } = computeReturns(before ? series.filter((s) => s.date > before.date) : series, start)

    const bars = await loadTotalReturnBars(db, symbol, { start: new Date(Date.parse(start.date) - 14 * 86_400_000) })
    // A period that starts at a snapshot starts at that day's close; one that starts with the account, at the close before.
    const growth = benchmarkGrowth(bars, points.map((p) => p.date), { includeFirstDay: !before })
    const pct = (g) => (g == null ? null : (g - 1) * 100)
    return {
      from: start.date, to: today, days, ...returns,
      benchmark: { symbol, pct: pct(growth.at(-1)) },
      series: points.map((p, i) => ({
        date: p.date, equity: p.equityCents / 100, netDeposits: p.netDepositsCents / 100, portfolioPct: pct(p.growth), benchmarkPct: pct(growth[i]),
      })),
    }
  }))

  router.get('/:id/transfers', handle(async (req) => ({ transfers: await listTransfers(pg, req.account.id) })))

  router.post('/:id/transfers', validate(transferBody), handle(async (req, res) => {
    const { direction, amount, reference } = req.body
    const { transfer, replay } = await transferCash(pg, await quotesFor(req.account.id), {
      accountId: req.account.id, direction, amountCents: Math.round(amount * 100), reference,
    })
    if (!replay) res.status(201)
    return { transfer }
  }))

  router.get('/:id/lots', validate(lotsQuery, 'query'), handle(async (req) => {
    const rows = await pg.query(
      `SELECT id, symbol, opened_on::text AS opened_on, quantity, remaining, cost_cents, fee_cents FROM tax_lots
        WHERE account_id = $1 AND remaining <> 0 AND ($2::text IS NULL OR symbol = $2) ORDER BY symbol, opened_on, created_at, id`,
      [req.account.id, req.validatedQuery.symbol ?? null],
    )
    return {
      lots: rows.map((r) => ({
        id: r.id, symbol: r.symbol, openedOn: r.opened_on, quantity: Number(r.quantity), remaining: Number(r.remaining),
        cost: Number(r.cost_cents) / 100, fees: Number(r.fee_cents) / 100,
      })),
    }
  }))

  router.get('/:id/gains', validate(gainsQuery, 'query'), handle((req) =>
    gainsReport(pg, req.account.id, req.validatedQuery.year ?? Number(marketDate().slice(0, 4)))))

  router.get('/:id/corporate-actions', handle(async (req) => ({ corporateActions: await listApplied(pg, req.account.id) })))

  router.get('/:id/reconciliations', handle(async (req) => ({ reconciliations: await listReconciliations(pg, req.account.id) })))

  const quotesFor = async (accountId) =>
    quotes.get((await pg.query('SELECT symbol FROM positions WHERE account_id = $1 AND quantity <> 0', [accountId])).map((r) => r.symbol))

  return router
}

const toAccount = (row) => ({ id: row.id, name: row.name, settlementDays: row.settlement_days })
