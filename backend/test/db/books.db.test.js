import { it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, noOrderLimits, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { applyCorporateActions, recordCorporateActions } from '../../src/books/corporateActions.js'
import { expireContracts, markContracts } from '../../src/books/contracts.js'
import { reconcileAccounts } from '../../src/books/reconcile.js'
import { takeSnapshots } from '../../src/books/snapshots.js'
import { storeBars } from '../../src/data/marketData.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { createDerivative } from '../../src/instruments/store.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'
import { addBusinessDays, isoDate, marketDate, tradeDateOf } from '../../src/posttrade/calendar.js'

const ACCOUNT = 'PAPER-001'
const CASH = 100_000_000
const today = marketDate()
const inDays = (n) => isoDate(new Date(Date.parse(today) + n * 86_400_000))

describeDb('account books', () => {
  let db
  let duck
  let app
  let prices
  let deps

  beforeEach(async () => {
    db = await freshDatabase()
    duck = openDatabase(':memory:')
    await initSchema(duck)
    prices = { AAPL: 150, IBM: 200, MSFT: 400 }
    await seed(db.pg, { cashCents: CASH })
    deps = { pg: db.pg, db: duck, quotes: testQuotes(db.pg, prices), isOpen: alwaysOpen }
    app = createApp(duck, { ...deps, orderLimits: noOrderLimits })
  })
  // Whatever a test did, its books must still agree with each other.
  afterEach(async () => {
    try {
      const [{ checks }] = await reconcileAccounts(db.pg, today)
      expect(checks.filter((c) => !c.passed)).toEqual(expectBroken ? [expect.anything()] : [])
    } finally {
      expectBroken = false
      await db?.drop()
    }
  })
  let expectBroken = false

  const api = (method, path) => request(app)[method](`/api/accounts/${ACCOUNT}${path}`)
  const send = (side, quantity, symbol = 'AAPL', extra = {}) =>
    request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), allowDuplicate: true, accountId: ACCOUNT, symbol, side, orderType: 'MARKET', quantity, ...extra,
    })
  async function trade(...args) {
    const res = await send(...args)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const { executionIds } = await executeOrder(deps, res.body.order.id)
    const statuses = []
    for (const id of executionIds) statuses.push((await settleExecution(deps, id)).status)
    return { executionIds, statuses }
  }
  const balance = async (code) =>
    Number((await db.pg.one('SELECT COALESCE(sum(debit_cents - credit_cents), 0)::bigint AS c FROM journal_lines WHERE ledger_code = $1', [code])).c)
  const position = async (symbol = 'AAPL') => {
    const row = await db.pg.one('SELECT quantity, cost_cents FROM positions WHERE symbol = $1', [symbol])
    return row && { quantity: Number(row.quantity), costCents: Number(row.cost_cents) }
  }
  /** Pretend everything so far happened `days` ago. */
  async function age(days) {
    await db.pg.query('UPDATE position_movements SET effective_on = effective_on - $1::int', [days])
    await db.pg.query('UPDATE tax_lots SET opened_on = opened_on - $1::int', [days])
    await db.pg.query('UPDATE instruments SET listed_on = listed_on - $1::int', [days])
  }
  const bar = (symbol, date, close) => ({ symbol, ts: new Date(`${date}T00:00:00Z`), open: close, high: close, low: close, close, volume: 1e9 })

  describeSettlement()
  function describeSettlement() {
    it('books a T+1 trade on trade date and moves the cash on settlement date', async () => {
      await api('patch', '').send({ settlementDays: 1 }).expect(200)
      const { executionIds, statuses } = await trade('BUY', 100)
      expect(new Set(statuses)).toEqual(new Set(['PENDING']))
      expect((await position()).quantity).toBe(100)
      expect(await balance('1000')).toBe(CASH)
      expect(await balance('2000')).toBeLessThan(-1_400_000)

      const { body } = await api('get', '')
      expect(body.cash).toBeLessThan(body.settledCash)
      expect((await settleExecution(deps, executionIds[0])).status).toBe('SKIPPED')

      const settleOn = addBusinessDays(tradeDateOf(), 1)
      const later = { ...deps, now: () => new Date(settleOn.getTime() + 20 * 3_600_000) }
      for (const id of executionIds) expect((await settleExecution(later, id)).status).toBe('SETTLED')
      expect(await balance('2000')).toBe(0)
      expect(await balance('1000')).toBeLessThan(CASH - 1_400_000)
      expect((await db.pg.one('SELECT status FROM orders')).status).toBe('SETTLED')
    })

    it('keeps a T+1 trade booked when its cash is missing on the day, and settles it on retry', async () => {
      await api('patch', '').send({ settlementDays: 1 })
      const { executionIds } = await trade('BUY', 100)
      const drain = (cents) => db.pg.transaction(async (tx) => {
        const { id } = await tx.one(`INSERT INTO journal_entries (reference_type, reference_id, description) VALUES ('FUNDING', $1, 't') RETURNING id`, [randomUUID()])
        await tx.query(`INSERT INTO journal_lines (entry_id, account_id, ledger_code, debit_cents, credit_cents)
                        VALUES ($1, $2, '1000', $3, $4), ($1, $2, '3100', $4, $3)`, [id, ACCOUNT, Math.max(cents, 0), Math.max(-cents, 0)])
      })
      await drain(-CASH)
      const later = { ...deps, now: () => new Date(Date.now() + 10 * 86_400_000) }
      expect((await settleExecution(later, executionIds[0])).status).toBe('FAILED')
      expect((await position()).quantity).toBe(100)
      await drain(CASH)
      expect((await settleExecution(later, executionIds[0], { retry: true })).status).toBe('SETTLED')
    })
  }

  it('sells the oldest lot first, or the lots an order names', async () => {
    await trade('BUY', 100)
    prices.AAPL = 160
    await trade('BUY', 100)
    const lotsOf = async () => (await api('get', '/lots?symbol=aapl')).body.lots
    const lots = await lotsOf()
    const dear = lots.filter((l) => l.cost / l.remaining > 155).map((l) => l.id)

    await trade('SELL', 100, 'AAPL', { lotIds: dear })
    expect((await lotsOf()).every((l) => l.cost / l.remaining < 155)).toBe(true)
    await trade('SELL', 40)
    expect((await lotsOf()).reduce((n, l) => n + l.remaining, 0)).toBe(60)

    expect((await send('SELL', 10, 'AAPL', { lotIds: [randomUUID()] })).body.kind).toBe('invalid_lots')
    const { body } = await api('get', '/gains')
    expect(body.sales.reduce((n, s) => n + s.quantity, 0)).toBe(140)
    expect(body.sales.every((s) => s.term === 'SHORT')).toBe(true)
  })

  it('buys and writes options at 100 times the price, and closes them at a gain', async () => {
    const { symbol: long } = await createDerivative(db.pg, { assetClass: 'OPTION', underlying: 'AAPL', expiresOn: inDays(60), optionRight: 'CALL', strike: 150, multiplier: 100 })
    const { symbol: short } = await createDerivative(db.pg, { assetClass: 'OPTION', underlying: 'AAPL', expiresOn: inDays(60), optionRight: 'PUT', strike: 140, multiplier: 100 })
    prices[long] = { price: 5, underlyingPrice: 150 }
    prices[short] = { price: 3, underlyingPrice: 150 }
    await trade('BUY', 2, long)
    await trade('SELL', 1, short)
    expect(await position(long)).toMatchObject({ quantity: 2 })
    const written = await position(short)
    expect(written.quantity).toBe(-1)
    expect(written.costCents).toBeLessThan(-29_000)
    expect((await api('get', '')).body.margin).toBeGreaterThan(1000)

    prices[long] = { price: 8, underlyingPrice: 155 }
    prices[short] = { price: 1, underlyingPrice: 155 }
    await trade('SELL', 2, long)
    await trade('BUY', 1, short)
    expect(await balance('1250')).toBe(0)
    expect(-(await balance('4000'))).toBeGreaterThan(75_000) // about $600 and $200
    expect((await api('get', '')).body.margin).toBe(0)
  })

  it('takes margin, not cost, for a future, pays its gains daily, and settles it at expiry', async () => {
    await seed(db.pg, { symbols: ['ESX'] })
    const { symbol } = await createDerivative(db.pg, { assetClass: 'FUTURE', symbol: 'ESTEST', priceSymbol: 'ESX', expiresOn: inDays(30), multiplier: 50, marginRate: 0.1 })
    prices[symbol] = 5000
    await trade('SELL', 2, symbol)
    const cash = await balance('1000')
    expect(cash).toBeGreaterThan(CASH - 50_000) // fees and slippage only
    expect((await api('get', '')).body).toMatchObject({ margin: 50_000 })

    const opened = (await position(symbol)).costCents
    prices[symbol] = 4990
    const paid = await markContracts(db.pg, await deps.quotes.get([symbol]), ACCOUNT)
    expect(paid).toBe(-2 * 4990 * 50 * 100 - opened) // about 10 points x 50 x 2, less slippage
    expect(await markContracts(db.pg, await deps.quotes.get([symbol]), ACCOUNT)).toBe(0)
    expect(await balance('1000')).toBe(cash + paid)

    await db.pg.query('UPDATE instruments SET expires_on = $1 WHERE symbol = $2', [inDays(-1), symbol])
    expect(await expireContracts(deps, today)).toEqual({ expired: [], waiting: [symbol] })
    await storeBars(duck, [bar('ESX', inDays(-1), 4980)])
    expect(await expireContracts(deps, today)).toEqual({ expired: [symbol], waiting: [] })
    expect(await position(symbol)).toEqual({ quantity: 0, costCents: 0 })
    expect(await balance('1000')).toBe(cash + paid + 100_000)
    expect((await send('BUY', 1, symbol)).body.risk.reasons[0]).toMatch(/expired/)
  })

  it('settles options in cash at expiry and expires orders still working in them', async () => {
    const terms = { assetClass: 'OPTION', underlying: 'AAPL', expiresOn: inDays(10), multiplier: 100 }
    const { symbol: itm } = await createDerivative(db.pg, { ...terms, optionRight: 'CALL', strike: 150 })
    const { symbol: otm } = await createDerivative(db.pg, { ...terms, optionRight: 'PUT', strike: 140 })
    prices[itm] = { price: 5, underlyingPrice: 150 }
    prices[otm] = { price: 2, underlyingPrice: 150 }
    await trade('BUY', 1, itm)
    await trade('SELL', 1, otm)
    const resting = (await send('BUY', 1, itm, { orderType: 'LIMIT', limitPrice: 1, timeInForce: 'GTC' })).body.order.id
    const before = await balance('1000')

    await db.pg.query('UPDATE instruments SET expires_on = $1 WHERE symbol = ANY($2)', [inDays(-1), [itm, otm]])
    await storeBars(duck, [bar('AAPL', inDays(-1), 162)])
    expect((await expireContracts(deps, today)).expired.sort()).toEqual([itm, otm].sort())
    expect(await balance('1000')).toBe(before + 120_000)
    expect(await balance('1250')).toBe(0)
    expect((await request(app).get(`/api/orders/${resting}`)).body.order.status).toBe('EXPIRED')
    const { sales } = (await api('get', '/gains')).body
    expect(sales.map((s) => s.reason)).toEqual(['EXPIRY', 'EXPIRY'])
  })

  it('pays a dividend once, to whoever held the shares before the ex-date', async () => {
    await trade('BUY', 100)
    await age(10)
    await trade('BUY', 50) // too late for the dividend
    await recordCorporateActions(db.pg, 'AAPL', { splits: [], dividends: [{ exDate: inDays(-2), amount: 0.25 }] })
    expect(await applyCorporateActions(deps)).toMatchObject([{ type: 'DIVIDEND', quantity: 100, cashCents: 2500 }])
    expect(await applyCorporateActions(deps)).toEqual([])
    expect(await balance('4200')).toBe(-2500)
    expect((await api('get', '')).body.pnl.dividends).toBe(25)
    expect((await api('get', '/corporate-actions')).body.corporateActions).toMatchObject([{ symbol: 'AAPL', amount: 0.25, cash: 25 }])
  })

  it('applies a split to shares, lots, options and resting orders, and pays for the fraction', async () => {
    await trade('BUY', 101)
    const { symbol: option } = await createDerivative(db.pg, { assetClass: 'OPTION', underlying: 'AAPL', expiresOn: inDays(60), optionRight: 'CALL', strike: 150, multiplier: 100 })
    const resting = (await send('BUY', 5, 'AAPL', { orderType: 'LIMIT', limitPrice: 100, timeInForce: 'GTC' })).body.order.id
    await db.pg.query(`UPDATE orders SET created_at = created_at - interval '10 days' WHERE id = $1`, [resting])
    await age(10)
    prices.AAPL = 100
    await storeBars(duck, [bar('AAPL', inDays(-1), 100)])
    await trade('SELL', 20) // after the split, before it was applied
    const cost = (await position()).costCents

    await recordCorporateActions(db.pg, 'AAPL', { splits: [{ exDate: inDays(-2), numerator: 3, denominator: 2 }], dividends: [] })
    expect(await applyCorporateActions(deps)).toMatchObject([{ type: 'SPLIT', quantity: 101, cashCents: 5000 }])
    const after = await position()
    expect(after.quantity).toBe(131) // 101 -> 151.5, less the half paid out and 20 sold
    expect(after.costCents).toBeLessThan(cost)
    expect(after.costCents).toBeGreaterThan(cost * 0.99)
    expect(await db.pg.one('SELECT strike_micros, multiplier::float8 AS m FROM instruments WHERE symbol = $1', [option])).toEqual({ strike_micros: '100000000', m: 150 })
    expect((await request(app).get(`/api/orders/${resting}`)).body.order.status).toBe('CANCELLED')
    expect(await applyCorporateActions(deps)).toEqual([])
  })

  it('moves deposits and withdrawals through the ledger, each reference once', async () => {
    const move = (direction, amount, reference) => api('post', '/transfers').send({ direction, amount, reference })
    expect((await move('DEPOSIT', 500.25, 'd1')).status).toBe(201)
    expect((await move('DEPOSIT', 500.25, 'd1')).status).toBe(200)
    expect((await move('DEPOSIT', 900, 'd1')).status).toBe(409)
    expect(await balance('1000')).toBe(CASH + 50_025)
    expect((await move('WITHDRAWAL', 2_000_000, 'w1')).body.kind).toBe('insufficient_cash')
    expect((await move('WITHDRAWAL', 500.25, 'w1')).status).toBe(201)
    expect((await move('DEPOSIT', 0.001, 'd2')).status).toBe(400)
    const { transfers } = (await api('get', '/transfers')).body
    expect(transfers.map((t) => t.amount)).toEqual([-500.25, 500.25, 1_000_000])
    const { body } = await api('get', '')
    expect(body).toMatchObject({ netDeposits: 1_000_000, pnl: { total: 0 } })
  })

  it('reports P&L by source that adds up, today against the last snapshot, and returns against a benchmark', async () => {
    await trade('BUY', 1000)
    await db.pg.query(`ALTER TABLE journal_entries DISABLE TRIGGER USER`)
    await db.pg.query(`UPDATE journal_entries SET posted_at = posted_at - interval '10 days'`)
    await db.pg.query('UPDATE position_movements SET effective_on = effective_on - 10')
    expect(await takeSnapshots(deps, inDays(-1))).toMatchObject({ skipped: [] })
    prices.AAPL = 165
    await trade('SELL', 400)
    await api('post', '/transfers').send({ direction: 'DEPOSIT', amount: 100_000, reference: 'more' }).expect(201)

    const { body } = await api('get', '')
    expect(body.dayPnl.since).toBe(inDays(-1))
    for (const pnl of [body.pnl, body.dayPnl]) {
      expect(pnl.total).toBeCloseTo(pnl.realised + pnl.unrealised + pnl.dividends - pnl.fees, 2)
    }
    expect(body.dayPnl.total).toBeGreaterThan(14_000)
    expect(body.dayPnl.realised).toBeGreaterThan(5_900)

    await storeBars(duck, [bar('SPY', inDays(-12), 500), bar('SPY', inDays(-1), 510), bar('SPY', today, 520)])
    const perf = (await api('get', '/performance').expect(200)).body
    expect(perf.series).toHaveLength(3) // opening, the snapshot, now
    expect(perf.timeWeighted.pct).toBeGreaterThan(1.2)
    expect(perf.timeWeighted.pct).toBeLessThan(1.6)
    expect(perf.benchmark).toMatchObject({ symbol: 'SPY' })
    expect(perf.benchmark.pct).toBeCloseTo(4)
    const recent = (await api('get', `/performance?from=${today}`)).body
    expect(recent.benchmark.pct).toBeCloseTo(1.96, 1)
  })

  it('raises one break for books that disagree', async () => {
    await trade('BUY', 100)
    await db.pg.query('UPDATE positions SET quantity = 90')
    const [{ reconciled, checks }] = await reconcileAccounts(db.pg, today)
    expect(reconciled).toBe(false)
    expect(checks.find((c) => c.name === 'POSITIONS_VS_FILLS').differences).toEqual([{ item: 'AAPL', actual: 90, expected: 100 }])
    await reconcileAccounts(db.pg, today)
    const { breaks } = (await request(app).get('/api/ops/breaks')).body
    expect(breaks).toHaveLength(2) // against the fills, and against the lots
    expect(breaks[0]).toMatchObject({ reportedBy: 'reconciliation-engine', breakType: 'CUSTODIAN_POSITION_BREAK' })
    await db.pg.query('UPDATE positions SET quantity = 100')
  })

  it('describes instruments, and refuses contracts that make no sense', async () => {
    const create = (body) => request(app).post('/api/instruments').send(body)
    const option = { assetClass: 'OPTION', underlying: 'aapl', expiresOn: isoDate(addBusinessDays(today, 30)), optionRight: 'CALL', strike: 150 }
    const made = await create(option)
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    expect(made.body).toMatchObject({ instrument: { multiplier: 100, underlying: 'AAPL', strike: 150 }, tradable: true })
    expect((await create(option)).status).toBe(409)
    expect((await create({ ...option, underlying: 'NOPE' })).status).toBe(422)
    expect((await create({ ...option, expiresOn: '2020-01-02' })).status).toBe(400)
    expect((await create({ assetClass: 'CFD', underlying: 'AAPL' })).body.instrument.symbol).toBe('AAPL-CFD')
    expect((await request(app).get('/api/instruments?assetClass=OPTION')).body.instruments).toHaveLength(1)
    expect((await request(app).get('/api/instruments/aapl')).body.instrument.assetClass).toBe('EQUITY')
    expect((await request(app).get('/api/instruments/ZZZ')).status).toBe(404)
  })
})
