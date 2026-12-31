import { it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, noOrderLimits, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'
import { StpPipeline } from '../../src/pipeline/stpPipeline.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const BAR = new Date('2026-01-05T00:00:00Z')
const NEXT_BAR = new Date('2026-01-06T00:00:00Z')

describeDb('changing and ending orders', () => {
  let db
  let app
  let prices
  let deps

  beforeEach(async () => {
    db = await freshDatabase()
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    prices = { AAPL: 150, IBM: 200 }
    await seed(db.pg)
    deps = { pg: db.pg, quotes: testQuotes(db.pg, prices), isOpen: alwaysOpen }
    app = createApp(duck, { ...deps, orderLimits: noOrderLimits })
  })
  afterEach(() => db?.drop())

  const send = (overrides = {}) =>
    request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), allowDuplicate: true, accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY',
      orderType: 'LIMIT', quantity: 1000, limitPrice: 140, ...overrides,
    })
  async function submit(overrides) {
    const res = await send(overrides)
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    return res.body.order.id
  }
  const orderOf = async (id) => (await request(app).get(`/api/orders/${id}`)).body.order
  const eventsOf = async (id) => (await request(app).get(`/api/orders/${id}/events`)).body.events
  const cancel = (id, body = {}) => request(app).post(`/api/orders/${id}/cancel`).send(body)
  const amend = (id, body) => request(app).patch(`/api/orders/${id}`).send(body)
  const market = (price, volume, barTs = BAR) => { prices.AAPL = { price, volume, barTs } }

  it('cancels a working order, gives its cash back, and accepts the same cancel twice', async () => {
    const id = await submit({ quantity: 4500 }) // $630,000 of $1,000,000
    expect((await send({ symbol: 'IBM', quantity: 2500, limitPrice: 200 })).status).toBe(422)
    expect((await cancel(id, { reason: 'changed my mind' })).body.order.status).toBe('CANCELLED')
    expect((await cancel(id)).status).toBe(200)
    expect((await eventsOf(id)).at(-1)).toMatchObject({ toStatus: 'CANCELLED', payload: { reason: 'changed my mind' } })
    expect((await send({ symbol: 'IBM', quantity: 2500, limitPrice: 200 })).status).toBe(201)
  })

  it('cancels only what is left of a partly filled order, which still settles', async () => {
    market(140, 4000)
    const id = await submit()
    const { outcome, executionIds } = await executeOrder(deps, id)
    expect(outcome).toBe('partial')
    expect((await cancel(id)).body.order).toMatchObject({ status: 'CANCELLED', filledQuantity: 400 })
    for (const e of executionIds) expect((await settleExecution(deps, e)).status).toBe('SETTLED')
    expect(await db.pg.one('SELECT quantity::int AS q FROM positions')).toEqual({ q: 400 })
    expect((await orderOf(id)).status).toBe('CANCELLED')
  })

  it('refuses to cancel or amend an order that is done, or does not exist', async () => {
    prices.AAPL = 139
    const id = await submit()
    await executeOrder(deps, id)
    expect((await cancel(id)).body.kind).toBe('not_cancellable')
    expect((await amend(id, { quantity: 5 })).body.kind).toBe('not_amendable')
    expect((await cancel('00000000-0000-4000-8000-000000000000')).status).toBe(404)
    expect((await amend(id, {})).status).toBe(400)
  })

  it('amends price and quantity, and the next pass fills on the new terms', async () => {
    const id = await submit()
    expect((await executeOrder(deps, id)).outcome).toBe('resting')
    const res = await amend(id, { limitPrice: 151, quantity: 500 })
    expect(res.body.order).toMatchObject({ limitPrice: 151, quantity: 500, status: 'WORKING' })
    expect((await eventsOf(id)).at(-1)).toMatchObject({
      eventType: 'ORDER_AMENDED', payload: { from: { quantity: 1000, limitPrice: 140 }, to: { quantity: 500, limitPrice: 151 } },
    })
    expect((await executeOrder(deps, id)).outcome).toBe('filled')
    expect((await orderOf(id)).filledQuantity).toBe(500)
  })

  it('leaves an order as it was when the new terms fail risk, fall below what filled, or are stale', async () => {
    market(140, 4000)
    const id = await submit()
    await executeOrder(deps, id)
    const refused = await amend(id, { quantity: 1_000_000 })
    expect(refused.status).toBe(422)
    expect(refused.body).toMatchObject({ kind: 'risk_rejected', order: { quantity: 1000 } })
    expect((await amend(id, { quantity: 400 })).body.kind).toBe('below_filled')
    expect((await amend(id, { quantity: 900, version: 1 })).status).toBe(409)
    expect((await orderOf(id)).quantity).toBe(1000)
    expect((await eventsOf(id)).at(-1).eventType).toBe('ORDER_AMEND_REJECTED')
  })

  it('judges an amended order without counting its own hold against it', async () => {
    const id = await submit({ quantity: 4500 })
    expect((await amend(id, { quantity: 4600 })).status).toBe(200)
  })

  it('has the pipeline fill an order as soon as it is amended into the market', async () => {
    const bus = new InMemoryEventBus()
    const pipeline = new StpPipeline({ ...deps, eventBus: bus, sweepMs: 600_000, logger: quiet })
    await pipeline.start()
    await pipeline.track(pipeline.sweep())
    const id = await submit()
    await amend(id, { limitPrice: 151 })
    await bus.publish('orders.events', { eventType: 'ORDER_AMENDED', aggregateId: id, payload: {} })
    await expect.poll(async () => (await orderOf(id)).status).toBe('FILLED')
    await pipeline.stop()
  })

  it('expires a DAY order at the close, and leaves a GTC order working', async () => {
    const day = await submit()
    const gtc = await submit({ timeInForce: 'GTC' })
    const { expiresAt } = await orderOf(day)
    expect((await orderOf(gtc)).expiresAt).toBeNull()

    const at = (offset) => ({ ...deps, now: () => new Date(Date.parse(expiresAt) + offset) })
    expect((await executeOrder(at(-1000), day)).outcome).toBe('resting')
    prices.AAPL = 130 // marketable, but too late
    expect((await executeOrder(at(0), day)).outcome).toBe('expired')
    expect((await orderOf(day)).status).toBe('EXPIRED')
    expect((await executeOrder(at(0), gtc)).outcome).toBe('filled')
  })

  it('fills up to a tenth of each bar\'s volume, shared between orders, and the rest on later bars', async () => {
    market(140, 6000)
    const first = await submit({ timeInForce: 'GTC' })
    const second = await submit({ timeInForce: 'GTC' })
    expect((await executeOrder(deps, first)).outcome).toBe('partial')
    expect(await orderOf(first)).toMatchObject({ status: 'PARTIALLY_FILLED', filledQuantity: 600 })
    expect((await executeOrder(deps, first)).outcome).toBe('resting')
    expect((await executeOrder(deps, second)).outcome).toBe('resting')

    market(139, 9000, NEXT_BAR)
    expect((await executeOrder(deps, first)).outcome).toBe('filled')
    expect((await executeOrder(deps, second)).outcome).toBe('partial')
    expect(await orderOf(second)).toMatchObject({ filledQuantity: 500 })
    // The average covers both days' fills.
    const fills = await db.pg.one('SELECT sum(quantity * price) / sum(quantity) / 1e6 AS avg FROM executions WHERE order_id = $1', [first])
    expect((await orderOf(first)).avgFillPrice).toBeCloseTo(Number(fills.avg), 5)
  })

  it('never fills more than the bar allows when orders race for it', async () => {
    market(140, 6000)
    const ids = []
    for (let i = 0; i < 4; i++) ids.push(await submit({ quantity: 400 }))
    await Promise.all(ids.map((id) => executeOrder(deps, id)))
    expect(await db.pg.one('SELECT sum(quantity)::int AS n FROM executions')).toEqual({ n: 600 })
  })

  it('gives IOC what there is and cancels the rest, and FOK everything or nothing', async () => {
    market(140, 4000)
    const fok = await submit({ timeInForce: 'FOK' })
    expect((await executeOrder(deps, fok)).outcome).toBe('cancelled')
    expect((await orderOf(fok)).filledQuantity).toBe(0)
    const ioc = await submit({ timeInForce: 'IOC' })
    await executeOrder(deps, ioc)
    expect(await orderOf(ioc)).toMatchObject({ status: 'CANCELLED', filledQuantity: 400 })
  })

  it('holds an order until its market opens, and cancels one that cannot wait', async () => {
    prices.AAPL = 130
    const gtc = await submit({ timeInForce: 'GTC' })
    const ioc = await submit({ timeInForce: 'IOC' })
    const at = (instant) => ({ ...deps, isOpen: undefined, now: () => new Date(instant) })
    const saturday = at('2026-01-10T16:00:00Z')
    expect((await executeOrder(saturday, gtc)).outcome).toBe('resting')
    expect((await executeOrder(saturday, ioc)).outcome).toBe('cancelled')
    expect((await eventsOf(ioc)).at(-1).payload.reason).toMatch(/market is closed/)
    expect((await executeOrder(at('2026-01-12T14:30:00Z'), gtc)).outcome).toBe('filled')
  })

  it('does not fill a waiting order on a price that has gone out of date', async () => {
    const gtc = await submit({ timeInForce: 'GTC' })
    prices.AAPL = { price: 130, asOf: BAR }
    const at = (instant) => ({ ...deps, now: () => new Date(instant) })
    expect((await executeOrder(at('2026-01-12T15:00:00Z'), gtc)).outcome).toBe('resting')
    prices.AAPL = { price: 130, asOf: new Date('2026-01-09T00:00:00Z') }
    expect((await executeOrder(at('2026-01-12T15:00:00Z'), gtc)).outcome).toBe('filled')
  })
})
