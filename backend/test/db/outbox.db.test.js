import { it, expect, beforeAll, afterAll } from 'vitest'
import { describeDb, freshDatabase } from './harness.js'
import { insertOutboxEvent } from '../../src/db/outbox.js'
import { OutboxRelay } from '../../src/events/outboxRelay.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { TOPICS } from '../../src/events/topics.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

describeDb('transactional outbox against Postgres', () => {
  let db

  beforeAll(async () => {
    db = await freshDatabase()
  })

  afterAll(async () => {
    await db?.drop()
  })

  const event = (aggregateId) => ({
    topic: TOPICS.ORDERS_EVENTS,
    aggregateType: 'order',
    aggregateId,
    eventType: 'ORDER_WORKING',
    payload: { aggregateId },
  })

  it('discards the event when the transaction that wrote it rolls back', async () => {
    await expect(
      db.pg.transaction(async (tx) => {
        await insertOutboxEvent(tx, event('rolled-back'))
        throw new Error('domain write failed')
      }),
    ).rejects.toThrow('domain write failed')

    const rows = await db.pg.query(`SELECT 1 FROM outbox_events WHERE aggregate_id = 'rolled-back'`)
    expect(rows).toHaveLength(0)
  })

  it('publishes committed events once, in commit order, and reports an empty backlog', async () => {
    await db.pg.transaction((tx) => insertOutboxEvent(tx, event('ord-1')))
    await db.pg.transaction((tx) => insertOutboxEvent(tx, event('ord-2')))

    const bus = new InMemoryEventBus()
    const relay = new OutboxRelay({ pg: db.pg, eventBus: bus, logger: quiet })

    expect(await relay.sweep()).toBe(2)
    expect(await relay.sweep()).toBe(0)
    expect(bus.getHistory().map((h) => h.key)).toEqual(['ord-1', 'ord-2'])

    const backlog = await relay.observe()
    expect(backlog).toMatchObject({ pending: 0, failed: 0, oldest_age_seconds: 0 })
  })

  it('lets two relays share the table without publishing a row twice', async () => {
    for (let i = 0; i < 20; i++) {
      await db.pg.transaction((tx) => insertOutboxEvent(tx, event(`shared-${i}`)))
    }
    const bus = new InMemoryEventBus()
    const a = new OutboxRelay({ pg: db.pg, eventBus: bus, batchSize: 5, logger: quiet })
    const b = new OutboxRelay({ pg: db.pg, eventBus: bus, batchSize: 5, logger: quiet })

    let total = 0
    for (let round = 0; round < 4; round++) {
      const [x, y] = await Promise.all([a.sweep(), b.sweep()])
      total += x + y
    }

    expect(total).toBe(20)
    const keys = bus.getHistory().map((h) => h.key)
    expect(new Set(keys).size).toBe(keys.length)
  })
})
