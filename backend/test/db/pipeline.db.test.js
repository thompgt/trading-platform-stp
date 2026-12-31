import { it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, noOrderLimits, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { OutboxRelay } from '../../src/events/outboxRelay.js'
import { worstPrice } from '../../src/execution/quoteModel.js'
import { computeFees } from '../../src/posttrade/fees.js'
import { StpPipeline } from '../../src/pipeline/stpPipeline.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { ACCOUNTS } from '../../src/posttrade/ledger.js'
import { postEntry } from '../../src/books/journal.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const CASH = 100_000_000 // $1,000,000

describeDb('straight-through pipeline', () => {
  let db
  let app
  let prices
  let deps

  beforeEach(async () => {
    db = await freshDatabase()
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    prices = { AAPL: 150, IBM: 200 }
    await seed(db.pg, { cashCents: CASH })
    deps = { pg: db.pg, quotes: testQuotes(db.pg, prices), isOpen: alwaysOpen }
    app = createApp(duck, { ...deps, orderLimits: noOrderLimits })
  })
  afterEach(() => db?.drop())

  async function submit(overrides = {}) {
    const res = await request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), allowDuplicate: true, accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY',
      orderType: 'LIMIT', quantity: 1000, limitPrice: 150, ...overrides,
    })
    expect(res.status).toBe(201)
    return res.body.order.id
  }
  const orderOf = async (id) => (await request(app).get(`/api/orders/${id}`)).body.order
  async function run(id) {
    const { outcome, executionIds } = await executeOrder(deps, id)
    const settled = []
    for (const e of executionIds) settled.push(await settleExecution(deps, e))
    return { outcome, executionIds, settled }
  }
  const ledger = async (code) =>
    Number((await db.pg.one(
      'SELECT COALESCE(sum(debit_cents - credit_cents), 0)::bigint AS c FROM journal_lines WHERE ledger_code = $1', [code],
    )).c)
  const position = (symbol = 'AAPL') => db.pg.one('SELECT * FROM positions WHERE symbol = $1', [symbol])

  /** Move cash out of the ledger, or back, behind the platform's back. */
  const moveCash = (cents) =>
    db.pg.transaction((tx) => postEntry(tx, {
      accountId: 'PAPER-001', type: 'FUNDING', reference: randomUUID(), description: 'test',
      amounts: { [ACCOUNTS.CASH]: cents, [ACCOUNTS.DEPOSITS]: -cents },
    }))

  /** A buy the account can no longer pay for: its cash is gone between fill and settlement. */
  async function failedSettlement() {
    const id = await submit()
    const { executionIds } = await executeOrder(deps, id)
    await moveCash(-CASH)
    const results = []
    for (const e of executionIds) results.push(await settleExecution(deps, e))
    return { id, executionIds, results }
  }

  it('carries an order from intake to a settled ledger on events alone', async () => {
    const bus = new InMemoryEventBus()
    // The sweep is far off, so only events can move the order.
    const pipeline = new StpPipeline({ ...deps, eventBus: bus, sweepMs: 600_000, logger: quiet })
    await pipeline.start()
    await pipeline.track(pipeline.sweep())
    const relay = new OutboxRelay({ pg: db.pg, eventBus: bus, intervalMs: 20, logger: quiet })
    relay.start()
    const id = await submit()
    await expect.poll(async () => (await orderOf(id)).status, { timeout: 10_000 }).toBe('SETTLED')
    await relay.stop()
    await pipeline.stop()

    const order = await orderOf(id)
    expect(order.filledQuantity).toBe(1000)
    expect(order.avgFillPrice).toBeLessThanOrEqual(150)
    const { events } = (await request(app).get(`/api/orders/${id}/events`)).body
    expect(events.map((e) => e.toStatus)).toEqual([
      'NEW', 'PENDING_RISK', 'WORKING',
      'PARTIALLY_FILLED', 'PARTIALLY_FILLED', 'PARTIALLY_FILLED', 'PARTIALLY_FILLED', 'FILLED',
      'ALLOCATED', 'SETTLED',
    ])
    expect(Number((await position()).quantity)).toBe(1000)
    expect(await ledger('1200')).toBe(Number((await position()).cost_cents))
    const fees = (await ledger('5000')) + (await ledger('5100'))
    expect(await ledger('1000')).toBe(CASH - (await ledger('1200')) - fees)
  })

  it('recovers by sweep alone when every event is lost', async () => {
    const id = await submit()
    const pipeline = new StpPipeline({ ...deps, eventBus: new InMemoryEventBus(), sweepMs: 50, logger: quiet })
    await pipeline.start()
    await expect.poll(async () => (await orderOf(id)).status, { timeout: 10_000 }).toBe('SETTLED')
    await pipeline.stop()
  })

  it('fills and settles once however many times, and however concurrently, it is asked', async () => {
    const id = await submit()
    const runs = await Promise.all(Array.from({ length: 5 }, () => executeOrder(deps, id)))
    expect(runs.filter((r) => r.outcome === 'filled')).toHaveLength(1)
    const { executionIds } = runs.find((r) => r.outcome === 'filled')
    await Promise.all([...executionIds, ...executionIds, ...executionIds].map((e) => settleExecution(deps, e)))

    expect(await db.pg.one(`SELECT count(*)::int AS n FROM journal_entries WHERE reference_type = 'TRADE'`)).toEqual({ n: executionIds.length })
    expect(Number((await position()).quantity)).toBe(1000)
    expect((await orderOf(id)).status).toBe('SETTLED')
  })

  it('takes sold shares off at cost, books the gain, and leaves no stray cents', async () => {
    prices.AAPL = 33.37
    await run(await submit({ quantity: 777, limitPrice: 33.37 }))
    prices.AAPL = 40
    await run(await submit({ side: 'SELL', quantity: 333, limitPrice: 38 }))
    expect(await ledger('1200')).toBe(Number((await position()).cost_cents))
    await run(await submit({ side: 'SELL', quantity: 444, limitPrice: 38 }))

    expect(await position()).toMatchObject({ cost_cents: '0', avg_cost_micros: '0' })
    expect(await ledger('1200')).toBe(0)
    expect(await ledger('4000')).toBeLessThan(0) // a credit: income
    const fees = (await ledger('5000')) + (await ledger('5100'))
    expect(await ledger('1000')).toBe(CASH - (await ledger('4000')) - fees)
  })

  it('rests a limit order until the market reaches it, and cancels an IOC that cannot trade', async () => {
    prices.AAPL = 200
    const day = await submit()
    const ioc = await submit({ timeInForce: 'IOC' })
    expect((await executeOrder(deps, day)).outcome).toBe('resting')
    expect((await orderOf(day)).status).toBe('WORKING')
    expect((await executeOrder(deps, ioc)).outcome).toBe('cancelled')
    expect((await orderOf(ioc)).status).toBe('CANCELLED')
    prices.AAPL = 149
    expect((await run(day)).outcome).toBe('filled')
    expect((await orderOf(day)).avgFillPrice).toBeLessThan(150)
  })

  it('records the arrival price and the quote each fill traded against', async () => {
    const id = await submit({ orderType: 'MARKET', limitPrice: undefined })
    const { arrivalPrice } = await orderOf(id)
    expect(arrivalPrice).toBeCloseTo(150, 0)
    await run(id)
    expect((await orderOf(id)).arrivalPrice).toBe(arrivalPrice)
    const fills = await db.pg.query('SELECT price::int, quote_bid::int AS bid, quote_ask::int AS ask, quote_source FROM executions')
    expect(fills.length).toBeGreaterThan(1)
    for (const f of fills) {
      expect(f.quote_source).toBe('synthetic')
      expect(f.bid).toBeLessThan(f.ask)
      expect(f.price).toBeGreaterThanOrEqual(f.ask)
    }
  })

  it('reserves enough for a market buy to settle after its spread and impact', async () => {
    const market = (quantity) => request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), allowDuplicate: true, accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'MARKET', quantity,
    })
    // Half in something else first, or concentration refuses the order before cash does.
    await run(await submit({ symbol: 'IBM', quantity: 2500, limitPrice: 200 }))
    const cash = await ledger('1000')
    // The most shares the cash covers at the worst price: fewer than at the last price.
    const needed = (quantity) => {
      const price = worstPrice({ symbol: 'AAPL', price: 150, assetClass: 'EQUITY' }, { side: 'BUY', quantity })
      const grossCents = Math.round(quantity * price * 100)
      return grossCents + computeFees({ side: 'BUY', qty: quantity, grossCents, assetClass: 'EQUITY' }).totalCents
    }
    let quantity = Math.floor(cash / 15_000)
    while (needed(quantity) > cash) quantity--
    const refused = await market(quantity + 1)
    expect(refused.status).toBe(422)
    expect(refused.body.error).toMatch(/buying power/)
    const res = await market(quantity)
    expect(res.status).toBe(201)
    const { settled } = await run(res.body.order.id)
    expect(settled.every((s) => s.status === 'SETTLED')).toBe(true)
  })

  it('holds the cash of a filled but unsettled buy against new orders', async () => {
    prices.AAPL = 200
    await executeOrder(deps, await submit({ quantity: 3000, limitPrice: 200 }))
    const res = await request(app).post('/api/orders').send({
      clientOrderId: 'second', accountId: 'PAPER-001', symbol: 'IBM', side: 'BUY', orderType: 'LIMIT', quantity: 3000, limitPrice: 200,
    })
    expect(res.status).toBe(422)
    expect(res.body.risk.reasons.join(' ')).toMatch(/buying power/)
  })

  it('raises a break for an unfunded fill, posts nothing, and settles it after approval and retry', async () => {
    const { id, results } = await failedSettlement()
    expect(results.every((r) => r.status === 'FAILED')).toBe(true)
    expect(await position()).toBeNull()
    expect((await orderOf(id)).status).toBe('ALLOCATED')

    const { breaks } = (await request(app).get('/api/ops/breaks')).body
    expect(breaks).toHaveLength(results.length)
    expect(breaks[0]).toMatchObject({
      breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS', reportedBy: 'settlement-engine',
      diagnosis: { source: 'runbook', proposedAction: 'SWEEP_FUNDS' },
    })

    await moveCash(CASH)
    const url = (b, step) => `/api/ops/breaks/${b.id}/${step}`
    expect((await request(app).post(url(breaks[0], 'retry'))).body.kind).toBe('not_approved')
    for (const b of breaks) {
      await request(app).post(url(b, 'decision')).send({ decision: 'APPROVE', officerId: 'checker' }).expect(200)
      const retried = await request(app).post(url(b, 'retry')).expect(200)
      expect(retried.body).toMatchObject({ settlement: 'SETTLED', break: { status: 'RESOLVED' } })
    }
    expect((await orderOf(id)).status).toBe('SETTLED')
    expect((await request(app).post(url(breaks[0], 'retry'))).status).toBe(409)
  })

  it('leaves a retry that still cannot settle open, without a second break', async () => {
    const { executionIds } = await failedSettlement()
    const again = await settleExecution(deps, executionIds[0], { retry: true })
    expect(again.status).toBe('FAILED')
    expect(await db.pg.one('SELECT attempts FROM settlements WHERE execution_id = $1', [executionIds[0]])).toEqual({ attempts: 2 })
    expect(await db.pg.one('SELECT count(*)::int AS n FROM ops_breaks')).toEqual({ n: executionIds.length })
  })
})

describeDb('records that survive a restart', () => {
  let db
  let duck
  const freshApp = () => createApp(duck, { pg: db.pg })

  beforeEach(async () => {
    db = await freshDatabase()
    duck = openDatabase(':memory:')
    await initSchema(duck)
  })
  afterEach(() => db?.drop())

  it('keeps settlement runs, and renders the same PDF from the stored copy', async () => {
    const body = {
      symbol: 'AAPL', startingCash: 100000, valuationDate: '2025-03-12',
      fills: [
        { ts: '2025-03-05T14:30:00.000Z', side: 'BUY', qty: 500, price: 50.25 },
        { ts: '2025-03-06T14:30:00.000Z', side: 'SELL', qty: 200, price: 52.5 },
      ],
    }
    const { body: run } = await request(freshApp()).post('/api/settlement/run').send(body).expect(200)

    const app = freshApp()
    expect((await request(app).get(`/api/settlement/${run.runId}`)).body).toEqual(run)
    expect((await request(app).get('/api/settlement/runs')).body.runs).toMatchObject([{ runId: run.runId, summary: run.summary }])
    const pdf = await request(app).get(`/api/settlement/${run.runId}/report.pdf`).expect(200)
    expect(pdf.body.subarray(0, 5).toString()).toBe('%PDF-')
    await request(app).delete(`/api/settlement/${run.runId}`).expect(200)
    await request(app).get(`/api/settlement/${run.runId}`).expect(404)
  })

  it('keeps breaks and their decisions, with maker-checker enforced by the database too', async () => {
    const report = { id: 'brk-1', breakType: 'SSI_MISMATCH', reportedBy: 'maker' }
    await request(freshApp()).post('/api/ops/breaks').send(report).expect(201)
    const app = freshApp()
    await request(app).post('/api/ops/breaks').send(report).expect(409)
    await request(app).post('/api/ops/breaks/brk-1/decision').send({ decision: 'APPROVE', officerId: 'maker' }).expect(403)
    await expect(db.pg.query(`UPDATE ops_breaks SET decided_by = 'maker'`)).rejects.toThrow(/maker_is_not_checker/)
    const decide = (officerId) =>
      request(app).post('/api/ops/breaks/brk-1/decision').send({ decision: 'APPROVE', officerId })
    const statuses = (await Promise.all([decide('a'), decide('b')])).map((r) => r.status).sort()
    expect(statuses).toEqual([200, 409])
    expect((await request(app).post('/api/ops/breaks/brk-1/retry')).body.kind).toBe('not_retryable')
  })
})
