import { it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { alwaysOpen, describeDb, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { OutboxRelay } from '../../src/events/outboxRelay.js'
import { StpPipeline } from '../../src/pipeline/stpPipeline.js'
import { startTracing } from '../../src/tracing.js'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

describeDb('order tracing', () => {
  const exporter = new InMemorySpanExporter()
  let db
  let stopTracing

  beforeAll(async () => {
    db = await freshDatabase()
    await seed(db.pg)
    stopTracing = startTracing({ processor: new SimpleSpanProcessor({ exporter }) })
  })
  afterAll(async () => {
    await stopTracing?.()
    await db?.drop()
  })

  it('joins the request, the fills and every settlement into the caller\'s one trace', async () => {
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    const bus = new InMemoryEventBus()
    const quotes = testQuotes(db.pg, { AAPL: 150 })
    const app = createApp(duck, { pg: db.pg, eventBus: bus, quotes })
    const pipeline = new StpPipeline({ pg: db.pg, eventBus: bus, quotes, isOpen: alwaysOpen, sweepMs: 600_000, logger: quiet })
    await pipeline.start()
    await pipeline.track(pipeline.sweep())
    const relay = new OutboxRelay({ pg: db.pg, eventBus: bus, intervalMs: 20, logger: quiet })
    relay.start()

    const traceId = 'a'.repeat(32)
    const res = await request(app).post('/api/orders').set('traceparent', `00-${traceId}-${'b'.repeat(16)}-01`).send({
      clientOrderId: 'T-1', accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'LIMIT', quantity: 100, limitPrice: 150,
    })
    await expect.poll(async () => (await db.pg.one('SELECT status FROM orders WHERE id = $1', [res.body.order.id])).status, { timeout: 10_000 }).toBe('SETTLED')
    await relay.stop()
    await pipeline.stop()

    const spans = exporter.getFinishedSpans()
    // Nothing else is traced: the relay and the sweep polled throughout.
    expect(new Set(spans.map((s) => s.spanContext().traceId))).toEqual(new Set([traceId]))
    const named = (name) => spans.filter((s) => s.name === name)
    expect(named('POST /api/orders')).toHaveLength(1)
    expect(named('execute order')).toHaveLength(1)
    expect(named('settle fill')).toHaveLength(5)
    expect(named('postgres INSERT').length).toBeGreaterThan(0)
    // Values stay out of spans.
    expect(JSON.stringify(named('postgres INSERT').map((s) => s.attributes))).not.toContain('T-1')
  })
})
