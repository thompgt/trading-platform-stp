import { it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { TOPICS } from '../../src/events/topics.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { createTickStore } from '../../src/ticks/tickStore.js'
import { TickWriter } from '../../src/ticks/tickWriter.js'

describeDb('tick writer', () => {
  let db
  let duck
  let app
  let deps
  let bus
  let errors
  const writers = []

  beforeEach(async () => {
    db = await freshDatabase()
    duck = openDatabase(':memory:')
    await initSchema(duck)
    await seed(db.pg)
    deps = { pg: db.pg, quotes: testQuotes(db.pg, { AAPL: { price: 150, vwap: 149.5 }, IBM: 200 }), isOpen: alwaysOpen }
    app = createApp(duck, deps)
    bus = new InMemoryEventBus()
    errors = []
  })
  afterEach(async () => {
    for (const w of writers.splice(0)) await w.stop()
    await db?.drop()
    await duck?.close()
  })

  function writer({ store = createTickStore({ db: duck }), ...options } = {}) {
    const logger = { info() {}, warn() {}, error: (_, { err }) => errors.push(err.message) }
    const made = new TickWriter({ pg: db.pg, eventBus: bus, store, catchUpMs: 600_000, logger, ...options })
    writers.push(made)
    return made
  }
  /** Fill one order; returns its id and those of its fills. */
  async function trade(overrides = {}) {
    const res = await request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'MARKET', quantity: 1000, ...overrides,
    })
    expect(res.status).toBe(201)
    return { id: res.body.order.id, arrivalPrice: res.body.order.arrivalPrice, ...(await executeOrder(deps, res.body.order.id)) }
  }
  const announce = (executionId) => bus.publish(TOPICS.EXECUTIONS_FILLS, { eventType: 'FILL_CAPTURED', payload: { fill: { id: executionId } } })
  const report = () => createTickStore({ db: duck }).costReport()

  it('rebuilds the same report from Postgres after the tick data is deleted', async () => {
    const first = await trade()
    const second = await trade({ symbol: 'IBM', quantity: 500 })
    await writer().catchUp()
    const before = await report()
    expect(before.map((r) => r.orderId)).toEqual([first.id, second.id])
    expect(before[0]).toMatchObject({ quantity: 1000, quotedQuantity: 1000, arrivalPrice: first.arrivalPrice, quoteSource: 'synthetic' })
    expect(before.every((r) => r.midCostBps > 0)).toBe(true)
    expect(before.map((r) => [r.vwapQuantity, r.avgVwap])).toEqual([[1000, 149.5], [0, null]])

    await duck.run('DROP TABLE tick_fills')
    await duck.run('DROP TABLE tick_quotes')
    await writer().catchUp()
    expect(await report()).toEqual(before)
  })

  it('copies each fill as its event arrives, once however often it is delivered', async () => {
    const w = writer()
    await w.start()
    await expect.poll(() => w.since).not.toBeNull() // the first catch-up is over
    const { executionIds } = await trade()
    for (const id of [...executionIds, ...executionIds]) await announce(id)
    await expect.poll(async () => (await report())[0]?.quantity).toBe(1000)
    await w.stop()
    expect((await report())[0].quantity).toBe(1000)
    expect(errors).toEqual([])
  })

  it('carries on through a failing store, and catches up when it returns', async () => {
    const working = createTickStore({ db: duck })
    let down = true
    const store = { ...working, appendFills: async (f) => { if (down) throw new Error('store down'); return working.appendFills(f) } }
    const w = writer({ store, catchUpMs: 50 })
    await w.start()
    const { outcome, executionIds } = await trade()
    expect(outcome).toBe('filled')
    await announce(executionIds[0])
    await expect.poll(() => errors.length).toBeGreaterThan(0)
    expect(await report()).toEqual([])
    down = false
    await expect.poll(async () => (await report())[0]?.quantity).toBe(1000)
  })

  it('later passes read only recent fills, and still pick up new ones', async () => {
    await trade()
    const copied = []
    const store = { appendQuotes: async () => {}, appendFills: async (fills) => { copied.push(fills.length) } }
    const w = writer({ store, overlapMs: 0 })
    await w.catchUp()
    const { executionIds } = await trade({ symbol: 'IBM' })
    await w.catchUp()
    await w.catchUp()
    expect(copied).toEqual([executionIds.length, executionIds.length, 0])
  })
})
