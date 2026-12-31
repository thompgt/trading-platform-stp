import { it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import { describeDb, freshDatabase, noOrderLimits, seed } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { addBusinessDays, lastClosedSession } from '../../src/posttrade/calendar.js'
import { storeBars } from '../../src/data/marketData.js'

describeDb('order intake against Postgres', () => {
  let db
  let app
  let seq = 0

  beforeAll(async () => {
    db = await freshDatabase()
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    const lastSession = lastClosedSession()
    await storeBars(duck, [
      ...Object.entries({ AAPL: 150, MSFT: 400, IBM: 300, ORCL: 300 }).map(([symbol, close]) => (
        { symbol, ts: new Date(`${lastSession}T00:00:00Z`), open: close, high: close, low: close, close, volume: 1 })),
      { symbol: 'OLD', ts: addBusinessDays(lastSession, -5), open: 50, high: 50, low: 50, close: 50, volume: 1 },
    ])
    await seed(db.pg, { symbols: ['AAPL', 'MSFT', 'IBM', 'ORCL', 'UNPRICED', 'OLD'] })
    app = createApp(duck, { pg: db.pg, orderLimits: noOrderLimits })
  })

  afterAll(async () => {
    await db?.drop()
  })

  const limitBuy = (overrides = {}) => ({
    clientOrderId: `c-${++seq}`, allowDuplicate: true,
    accountId: 'PAPER-001',
    symbol: 'AAPL',
    side: 'BUY',
    orderType: 'LIMIT',
    quantity: 100,
    limitPrice: 150.25,
    ...overrides,
  })

  it('accepts an order, works it, and records NEW → PENDING_RISK → WORKING', async () => {
    const res = await request(app).post('/api/orders').send(limitBuy())

    expect(res.status).toBe(201)
    expect(res.body.order).toMatchObject({ status: 'WORKING', limitPrice: 150.25, quantity: 100, version: 3 })

    const events = await request(app).get(`/api/orders/${res.body.order.id}/events`)
    expect(events.body.events.map((e) => [e.sequence, e.toStatus])).toEqual([
      [1, 'NEW'],
      [2, 'PENDING_RISK'],
      [3, 'WORKING'],
    ])

    const outbox = await db.pg.query(`SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at`, [
      res.body.order.id,
    ])
    expect(outbox.map((r) => r.event_type)).toEqual(['ORDER_NEW', 'ORDER_PENDING_RISK', 'ORDER_WORKING'])
  })

  it('replays the first response for a retried submission, without a second order', async () => {
    const body = limitBuy()
    const first = await request(app).post('/api/orders').set('Idempotency-Key', 'retry-1').send(body)
    const second = await request(app).post('/api/orders').set('Idempotency-Key', 'retry-1').send(body)

    expect(second.status).toBe(first.status)
    expect(second.headers['idempotent-replay']).toBe('true')
    expect(second.body.order.id).toBe(first.body.order.id)
  })

  it('refuses an idempotency key reused for a different order', async () => {
    await request(app).post('/api/orders').set('Idempotency-Key', 'reuse-1').send(limitBuy())
    const res = await request(app).post('/api/orders').set('Idempotency-Key', 'reuse-1').send(limitBuy())
    expect(res.status).toBe(409)
    expect(res.body.kind).toBe('idempotency_conflict')
  })

  it('books exactly one order when the same submission races itself', async () => {
    const body = limitBuy()
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => request(app).post('/api/orders').set('Idempotency-Key', 'race-1').send(body)),
    )

    expect(responses.every((r) => r.status === 201)).toBe(true)
    expect(new Set(responses.map((r) => r.body.order.id)).size).toBe(1)
    const [{ n }] = await db.pg.query(`SELECT count(*)::int AS n FROM orders WHERE client_order_id = $1`, [
      body.clientOrderId,
    ])
    expect(n).toBe(1)
  })

  it('refuses an order for an account that does not exist', async () => {
    const res = await request(app).post('/api/orders').send(limitBuy({ accountId: 'NOPE' }))
    expect(res.status).toBe(422)
    expect(res.body.kind).toBe('unknown_account')
  })

  it('rejects, and keeps on record, an order the account cannot fund', async () => {
    const res = await request(app).post('/api/orders').send(limitBuy({ quantity: 100_000 }))

    expect(res.status).toBe(422)
    expect(res.body.kind).toBe('risk_rejected')
    expect(res.body.order.status).toBe('REJECTED')
    expect(res.body.risk.reasons[0]).toMatch(/Insufficient buying power/)
  })

  it('counts cash reserved by working buys, so two orders cannot spend it twice', async () => {
    // Starting cash is $1,000,000 and earlier tests left working buys. Each of these needs
    // ~$600k (concentration aside, which is checked per symbol), so at most one fits.
    const a = await request(app).post('/api/orders').send(limitBuy({ symbol: 'IBM', quantity: 2000, limitPrice: 300 }))
    const b = await request(app).post('/api/orders').send(limitBuy({ symbol: 'ORCL', quantity: 2000, limitPrice: 300 }))
    expect([a.status, b.status]).toContain(422)
    const rejected = a.status === 422 ? a : b
    expect(rejected.body.risk.reasons.join(' ')).toMatch(/buying power/)
  })

  it('judges a market order at the last close, and refuses one with no market data', async () => {
    const priced = await request(app)
      .post('/api/orders')
      .send(limitBuy({ symbol: 'MSFT', orderType: 'MARKET', limitPrice: undefined, quantity: 10 }))
    expect(priced.status).toBe(201)

    const unpriced = await request(app)
      .post('/api/orders')
      .send(limitBuy({ symbol: 'UNPRICED', orderType: 'MARKET', limitPrice: undefined, quantity: 10 }))
    expect(unpriced.status).toBe(422)
    expect(unpriced.body.risk.reasons[0]).toMatch(/No market price for UNPRICED/)

    const typo = await request(app).post('/api/orders').send(limitBuy({ symbol: 'APPL' }))
    expect(typo.status).toBe(422)
    expect(typo.body.risk.reasons[0]).toMatch(/Unknown symbol APPL/)
  })

  it('refuses to sell shares the account does not hold', async () => {
    const res = await request(app).post('/api/orders').send(limitBuy({ side: 'SELL' }))
    expect(res.status).toBe(422)
    expect(res.body.risk.reasons[0]).toMatch(/Short selling is not allowed/)
  })

  it('lists with filters and bounded pagination, and validates the query', async () => {
    const res = await request(app).get('/api/orders').query({ status: 'REJECTED', limit: 2 })
    expect(res.status).toBe(200)
    expect(res.body.orders.length).toBeLessThanOrEqual(2)
    expect(res.body.orders.every((o) => o.status === 'REJECTED')).toBe(true)
    expect(res.body.total).toBeGreaterThanOrEqual(res.body.orders.length)

    expect((await request(app).get('/api/orders').query({ limit: 10_000 })).status).toBe(400)
    expect((await request(app).get('/api/orders').query({ status: 'BOGUS' })).status).toBe(400)
  })

  it('answers 400 for a malformed order id and 404 for an unknown one', async () => {
    expect((await request(app).get('/api/orders/not-a-uuid')).status).toBe(400)
    expect((await request(app).get('/api/orders/00000000-0000-4000-8000-000000000000')).status).toBe(404)
  })

  it('refuses to trade on an old price, and says how old it is', async () => {
    const res = await request(app).post('/api/orders').send(limitBuy({ symbol: 'OLD', limitPrice: 50 }))
    expect(res.status).toBe(422)
    expect(res.body.error).toMatch(/latest OLD price is from \d{4}-\d\d-\d\d, too old to trade on/)
  })
})
