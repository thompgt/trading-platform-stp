import { it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import { describeDb, freshDatabase } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { OutboxRelay } from '../../src/events/outboxRelay.js'
import { TOPICS } from '../../src/events/topics.js'
import { generateExecutionSchedule } from '../../src/execution/sor.js'
import { simulateVenueExecution } from '../../src/execution/venueSim.js'
import { processRealtimeSettlement } from '../../src/posttrade/realtimeSettlement.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

/**
 * The straight-through path as far as it is wired today: intake and risk on Postgres, the
 * outbox relayed to the bus, then routing, simulated fills and per-fill DVP settlement.
 * Fills do not yet update the order row or post to the journal (Phase 5).
 */
describeDb('straight-through lifecycle', () => {
  let db
  let app
  let bus

  beforeAll(async () => {
    db = await freshDatabase()
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    bus = new InMemoryEventBus()
    app = createApp(duck, { pg: db.pg, eventBus: bus, paperStartingCashCents: 50_000_000 })
  })

  afterAll(async () => {
    await db?.drop()
  })

  it('takes an order from intake through risk, routing, fills and balanced settlement', async () => {
    const res = await request(app).post('/api/orders').send({
      clientOrderId: 'STP-1',
      accountId: 'PAPER-001',
      symbol: 'AAPL',
      side: 'BUY',
      orderType: 'LIMIT',
      quantity: 1000,
      limitPrice: 150,
    })
    expect(res.status).toBe(201)
    const order = res.body.order

    await new OutboxRelay({ pg: db.pg, eventBus: bus, logger: quiet }).sweep()
    expect(bus.getHistory(TOPICS.ORDERS_EVENTS).map((h) => h.event.eventType)).toEqual([
      'ORDER_NEW',
      'ORDER_PENDING_RISK',
      'ORDER_WORKING',
    ])

    const slices = generateExecutionSchedule(order, { algo: 'VWAP', slices: 4 })
    const fills = await simulateVenueExecution(order, slices, 150, { eventBus: bus })
    expect(fills.reduce((a, f) => a + f.quantity, 0)).toBe(1000)
    expect(fills.every((f) => f.price <= 150)).toBe(true)

    const books = { cashCents: 50_000_000, positions: {} }
    for (const fill of fills) {
      const { status, settlement } = await processRealtimeSettlement(fill, books, { eventBus: bus })
      expect(status).toBe('SETTLED')
      const debits = settlement.journalLines.reduce((a, l) => a + l.debitCents, 0)
      const credits = settlement.journalLines.reduce((a, l) => a + l.creditCents, 0)
      expect(debits).toBe(credits)
    }
    expect(books.positions.AAPL).toBe(1000)
    expect(bus.getHistory(TOPICS.SETTLEMENT_EVENTS)).toHaveLength(fills.length)
  })
})
