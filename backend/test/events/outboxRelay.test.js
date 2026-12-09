import { describe, it, expect, vi } from 'vitest'
import { insertOutboxEvent } from '../../src/db/outbox.js'
import { OutboxRelay } from '../../src/events/outboxRelay.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { TOPICS } from '../../src/events/topics.js'
import { register } from '../../src/metrics/registry.js'

/**
 * A stand-in for db/postgres.js with the same surface: `transaction(fn)` hands `fn` a handle
 * whose `query` resolves to rows. `respond(sql, params)` decides what each statement returns.
 */
function fakePg(respond = () => []) {
  const statements = []
  const tx = {
    query: vi.fn(async (sql, params = []) => {
      statements.push({ sql, params })
      return respond(sql, params)
    }),
  }
  return {
    statements,
    tx,
    transaction: vi.fn(async (fn) => fn(tx)),
    one: vi.fn(async () => ({ pending: 0, failed: 0, oldest_age_seconds: 0 })),
  }
}

function pendingRow(overrides = {}) {
  return {
    id: 'outbox-1',
    aggregate_id: 'ord-101',
    topic: TOPICS.ORDERS_EVENTS,
    payload: {
      id: 'evt-1',
      eventType: 'ORDER_WORKING',
      topic: TOPICS.ORDERS_EVENTS,
      aggregateType: 'order',
      aggregateId: 'ord-101',
      payload: { symbol: 'AAPL', qty: 100 },
    },
    retry_count: 0,
    ...overrides,
  }
}

describe('insertOutboxEvent', () => {
  it('writes a validated envelope through the transaction handle', async () => {
    const pg = fakePg(() => [{ id: 'row-1', status: 'PENDING' }])

    const row = await insertOutboxEvent(pg.tx, {
      topic: TOPICS.ORDERS_EVENTS,
      aggregateType: 'order',
      aggregateId: 'ord-101',
      eventType: 'ORDER_WORKING',
      payload: { symbol: 'AAPL', qty: 100 },
    })

    expect(row).toEqual({ id: 'row-1', status: 'PENDING' })
    const [{ sql, params }] = pg.statements
    expect(sql).toMatch(/INSERT INTO outbox_events/)
    const envelope = JSON.parse(params[5])
    expect(envelope).toMatchObject({ eventType: 'ORDER_WORKING', aggregateId: 'ord-101' })
  })

  it('refuses to run without a transaction handle', async () => {
    await expect(insertOutboxEvent(null, {})).rejects.toThrow(/transaction handle/)
  })
})

describe('OutboxRelay', () => {
  it('publishes pending rows keyed by aggregate and marks them PUBLISHED', async () => {
    const bus = new InMemoryEventBus()
    const pg = fakePg((sql) => (sql.includes('FOR UPDATE SKIP LOCKED') ? [pendingRow()] : []))

    const published = await new OutboxRelay({ pg, eventBus: bus }).sweep()

    expect(published).toBe(1)
    const [record] = bus.getHistory(TOPICS.ORDERS_EVENTS)
    expect(record.key).toBe('ord-101')
    expect(record.event.payload.symbol).toBe('AAPL')
    expect(pg.statements.some((s) => /SET status = 'PUBLISHED'/.test(s.sql))).toBe(true)
  })

  it('keeps a row PENDING with its retry count when the bus rejects it', async () => {
    const bus = { publish: vi.fn().mockRejectedValue(new Error('broker down')) }
    const pg = fakePg((sql) => (sql.includes('FOR UPDATE SKIP LOCKED') ? [pendingRow()] : []))

    const published = await new OutboxRelay({ pg, eventBus: bus, logger: silent() }).sweep()

    expect(published).toBe(0)
    const update = pg.statements.find((s) => /SET status = \$1/.test(s.sql))
    expect(update.params).toEqual(['PENDING', 1, 'broker down', 'outbox-1'])
  })

  it('marks a row FAILED once it exhausts its retries', async () => {
    const bus = { publish: vi.fn().mockRejectedValue(new Error('broker down')) }
    const pg = fakePg((sql) =>
      sql.includes('FOR UPDATE SKIP LOCKED') ? [pendingRow({ retry_count: 4 })] : [],
    )

    await new OutboxRelay({ pg, eventBus: bus, maxRetries: 5, logger: silent() }).sweep()

    const update = pg.statements.find((s) => /SET status = \$1/.test(s.sql))
    expect(update.params[0]).toBe('FAILED')
  })

  it('exports the backlog as gauges', async () => {
    const pg = fakePg()
    pg.one.mockResolvedValue({ pending: 7, failed: 2, oldest_age_seconds: 42.5 })

    await new OutboxRelay({ pg, eventBus: new InMemoryEventBus() }).observe()

    const text = await register.metrics()
    expect(text).toMatch(/^stp_outbox_pending_events{[^}]*} 7$/m)
    expect(text).toMatch(/^stp_outbox_failed_events{[^}]*} 2$/m)
    expect(text).toMatch(/^stp_outbox_oldest_pending_age_seconds{[^}]*} 42.5$/m)
  })

  it('waits for a sweep in flight before reporting stopped', async () => {
    let release
    const pg = fakePg()
    pg.transaction.mockImplementation(() => new Promise((resolve) => (release = () => resolve(0))))
    const relay = new OutboxRelay({ pg, eventBus: new InMemoryEventBus(), intervalMs: 1, logger: silent() })

    relay.start()
    await vi.waitFor(() => expect(pg.transaction).toHaveBeenCalled())
    let stopped = false
    const stopping = relay.stop().then(() => (stopped = true))
    await new Promise((r) => setTimeout(r, 10))
    expect(stopped).toBe(false)

    release()
    await stopping
    expect(stopped).toBe(true)
  })
})

function silent() {
  return { info() {}, warn() {}, error() {}, debug() {} }
}

describe('OutboxRelay publish deadline', () => {
  it('counts a publish that never answers as a failed attempt instead of hanging', async () => {
    const bus = { publish: vi.fn(() => new Promise(() => {})) }
    const pg = fakePg((sql) => (sql.includes('FOR UPDATE SKIP LOCKED') ? [pendingRow()] : []))

    const relay = new OutboxRelay({ pg, eventBus: bus, publishTimeoutMs: 20, logger: silent() })

    expect(await relay.sweep()).toBe(0)
    const update = pg.statements.find((s) => /SET status = \$1/.test(s.sql))
    expect(update.params).toEqual(['PENDING', 1, 'publish timed out after 20ms', 'outbox-1'])
  })
})
