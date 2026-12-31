import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { createDerivative } from '../../src/instruments/store.js'
import { addBusinessDays, isoDate } from '../../src/posttrade/calendar.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'

describeDb('order safety', () => {
  let db
  let deps
  let app
  const prices = { AAPL: 150, MSFT: 400 }

  beforeEach(async () => {
    db = await freshDatabase()
    await seed(db.pg)
    deps = { pg: db.pg, quotes: testQuotes(db.pg, prices), isOpen: alwaysOpen }
    app = createApp({}, { ...deps, orderLimits: { maxOrderCents: 20_000_000, maxPerMinute: 4 } })
  })
  afterEach(() => db?.drop())

  const terms = (overrides = {}) => ({
    accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'LIMIT', quantity: 100, limitPrice: 140, timeInForce: 'GTC', ...overrides,
  })
  const send = (overrides) => request(app).post('/api/orders').send({ clientOrderId: randomUUID(), ...terms(overrides) })
  const preview = (overrides) => request(app).post('/api/orders/preview').send(terms(overrides))
  const count = async (table = 'orders') => (await db.pg.one(`SELECT count(*)::int AS n FROM ${table}`)).n
  const market = { orderType: 'MARKET', limitPrice: undefined }
  const buyAndSettle = async (quantity) => {
    const { id } = (await send({ ...market, quantity })).body.order
    for (const e of (await executeOrder(deps, id)).executionIds) await settleExecution(deps, e)
  }

  describe('size and rate limits', () => {
    it('refuses an order that is too big, also when an amendment makes it so', async () => {
      const big = await send({ quantity: 1500 })
      expect(big.status).toBe(422)
      expect(big.body.error).toMatch(/worth \$210000\.00 and the most allowed is \$200000\.00/)
      const { id } = (await send()).body.order
      const amended = await request(app).patch(`/api/orders/${id}`).send({ quantity: 1500 })
      expect(amended.status).toBe(422)
      expect(amended.body.error).toMatch(/most allowed/)
    })

    it('has a limit even when none is configured', async () => {
      app = createApp({}, deps)
      expect((await send({ quantity: 4000 })).body.error).toMatch(/most allowed is \$500000\.00/)
    })

    it('refuses the fifth order in a minute without recording it, but still replays a retry', async () => {
      const first = { clientOrderId: 'first', ...terms({ quantity: 1 }) }
      await request(app).post('/api/orders').send(first).expect(201)
      const results = await Promise.all([2, 3, 4, 5, 6].map((quantity) => send({ quantity })))
      expect(results.map((r) => r.status).sort()).toEqual([201, 201, 201, 429, 429])
      const refused = results.find((r) => r.status === 429)
      expect(refused.body).toMatchObject({ kind: 'order_rate_limited' })
      expect(refused.headers['retry-after']).toBe('60')
      expect(await count()).toBe(4)
      expect((await request(app).post('/api/orders').send(first)).headers['idempotent-replay']).toBe('true')
      expect((await preview({ quantity: 9 })).body.reasons[0]).toMatch(/limit is 4/)

      await db.pg.query(`UPDATE orders SET created_at = created_at - interval '2 minutes'`)
      await send({ quantity: 7 }).expect(201)
    })
  })

  describe('likely duplicates', () => {
    it('asks before sending the same order twice, and sends it when told to', async () => {
      const first = (await send()).body.order
      const twin = await send()
      expect(twin.status).toBe(409)
      expect(twin.body).toMatchObject({ kind: 'possible_duplicate', duplicateOf: { id: first.id, clientOrderId: first.clientOrderId } })
      expect(await count()).toBe(1)
      expect((await preview()).body).toMatchObject({ decision: 'ACCEPT', warnings: [expect.stringContaining(first.clientOrderId)] })
      await send({ allowDuplicate: true }).expect(201)
    })

    it('lets through different terms, a cancelled order sent again, and an old one', async () => {
      const { id } = (await send()).body.order
      await send({ limitPrice: 141 }).expect(201)
      await request(app).post(`/api/orders/${id}/cancel`).send({}).expect(200)
      await send().expect(201)
      await db.pg.query(`UPDATE orders SET created_at = created_at - interval '6 minutes'`)
      await send().expect(201)
    })

    it('catches a double click', async () => {
      const results = await Promise.all([send(), send()])
      expect(results.map((r) => r.status).sort()).toEqual([201, 409])
    })
  })

  describe('restricted list', () => {
    const restrict = (symbol = 'aapl') => request(app).post('/api/trading/restrictions').send({ symbol, reason: 'too volatile' })

    it('stops buying, allows selling out, and lifts again', async () => {
      await buyAndSettle(100)
      const res = await restrict().expect(201)
      expect(res.body.restriction).toMatchObject({ symbol: 'AAPL', reason: 'too volatile' })
      await restrict().expect(409)
      expect((await send()).body.error).toMatch(/AAPL is on your restricted list \(too volatile\)/)
      await send({ symbol: 'MSFT', limitPrice: 390 }).expect(201)
      await send({ ...market, side: 'SELL', quantity: 60 }).expect(201)

      expect((await request(app).get('/api/trading/restrictions')).body.restrictions).toHaveLength(1)
      await request(app).delete('/api/trading/restrictions/aapl').expect(200)
      await request(app).delete('/api/trading/restrictions/AAPL').expect(404)
      expect((await request(app).get('/api/trading/restrictions')).body.restrictions).toEqual([])
      expect((await preview()).body.reasons.join()).not.toMatch(/restricted/)
      expect(await count('symbol_restrictions')).toBe(1)
    })

    it('covers an option on the restricted share, and refuses amending an order up', async () => {
      const option = await createDerivative(db.pg, {
        assetClass: 'OPTION', underlying: 'AAPL', expiresOn: isoDate(addBusinessDays(new Date(), 30)), optionRight: 'CALL', strike: 150, multiplier: 100,
      })
      prices[option.symbol] = { price: 5, underlyingPrice: 150 }
      const { id } = (await send()).body.order
      await restrict()
      expect((await send({ symbol: option.symbol, quantity: 1, limitPrice: 5 })).body.error).toMatch(/AAPL is on your restricted list/)
      await request(app).patch(`/api/orders/${id}`).send({ quantity: 200 }).expect(422)
    })
  })

  describe('preview', () => {
    it('gives the figures the real order then gets, and leaves no trace', async () => {
      const seen = (await preview({ ...market, quantity: 200 }).expect(200)).body
      expect(await count()).toBe(0)
      expect(await count('order_events')).toBe(0)
      expect(await count('outbox_events')).toBe(0)
      expect(seen).toMatchObject({ decision: 'ACCEPT', reasons: [], warnings: [] })
      const { estimate } = seen
      expect(estimate).toMatchObject({ marketPrice: 150, marketable: true, buyingPower: 1_000_000, positionBefore: 0, positionAfter: 200, regulatoryFees: 0 })
      expect(estimate.price).toBeGreaterThan(150)
      expect(estimate.spreadAndImpact).toBeCloseTo(estimate.value - 30_000, 2)

      const { order } = (await send({ ...market, quantity: 200 })).body
      const { reserved_cents: held } = await db.pg.one('SELECT reserved_cents FROM orders WHERE id = $1', [order.id])
      expect(Number(held)).toBe(Math.round(estimate.buyingPowerHeld * 100))
      await executeOrder(deps, order.id)
      const filled = (await request(app).get(`/api/orders/${order.id}`)).body.order
      expect(filled.status).toBe('FILLED')
      expect(filled.avgFillPrice).toBeLessThanOrEqual(estimate.price)
      const [{ fees }] = await db.pg.query('SELECT sum(fee_cents)::int AS fees FROM executions WHERE order_id = $1', [order.id])
      expect(fees).toBe(Math.round(estimate.commission * 100))
    })

    it('agrees with the refusal the order would get, giving every reason', async () => {
      const bad = { quantity: 10_000, limitPrice: 200 }
      const seen = (await preview(bad)).body
      const sent = (await send(bad)).body
      expect(seen.decision).toBe('REJECT')
      expect(seen.reasons.length).toBeGreaterThan(2)
      expect(seen.reasons).toEqual(sent.risk.reasons)
    })

    it('prices a resting limit at its limit, and one that would trade now no worse than it', async () => {
      expect((await preview()).body.estimate).toMatchObject({ price: 140, marketable: false, spreadAndImpact: 0, value: 14_000 })
      const { estimate } = (await preview({ limitPrice: 150 })).body
      expect(estimate).toMatchObject({ price: 150, marketable: true, spreadAndImpact: 0 })
    })

    it('has no figures without a price, and says why', async () => {
      const seen = (await preview({ symbol: 'IBM' })).body
      expect(seen).toMatchObject({ decision: 'REJECT', estimate: null, reasons: [expect.stringMatching(/No market price for IBM/)] })
      await preview({ accountId: 'NOPE' }).expect(422)
      await preview({ quantity: 1.5 }).expect(400)
    })
  })

  describe('finding and exporting orders', () => {
    const ids = (res) => res.body.orders.map((o) => o.clientOrderId)
    beforeEach(async () => {
      await request(app).post('/api/orders').send({ ...terms(), clientOrderId: '=old' }).expect(201)
      // 23:30 in New York on 5 January, which is already the 6th in UTC.
      await db.pg.query(`UPDATE orders SET created_at = '2026-01-06T04:30:00Z'`)
      await request(app).post('/api/orders').send({ ...terms({ symbol: 'MSFT' }), clientOrderId: 'new' }).expect(201)
      await request(app).post('/api/orders').send({ ...terms({ side: 'SELL' }), clientOrderId: 'short' }).expect(422)
    })
    const find = (query) => request(app).get('/api/orders').query(query)

    it('filters by side and by New York day', async () => {
      expect(ids(await find({ side: 'SELL' }))).toEqual(['short'])
      expect(ids(await find({ from: '2026-01-05', to: '2026-01-05' }))).toEqual(['=old'])
      expect(ids(await find({ from: '2026-01-06' }))).toEqual(['short', 'new'])
      expect((await find({ to: '2026-01-04' })).body).toMatchObject({ orders: [], total: 0 })
      expect((await find({ from: 'yesterday' })).status).toBe(400)
    })

    it('exports what the filters match', async () => {
      const res = await request(app).get('/api/orders/export.csv').query({ side: 'BUY' }).expect(200)
      expect(res.headers['content-type']).toMatch(/text\/csv/)
      expect(res.headers['content-disposition']).toMatch(/orders\.csv/)
      const lines = res.text.trim().split('\r\n')
      expect(lines).toHaveLength(3)
      expect(lines[1]).toContain(',new,PAPER-001,MSFT,BUY,LIMIT,GTC,100,140,WORKING')
      expect(lines[2]).toContain(`,'=old,`)
    })
  })
})
