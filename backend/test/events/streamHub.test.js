import { describe, it, expect, vi, afterEach } from 'vitest'
import http from 'node:http'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { StreamHub, STREAM_TOPICS } from '../../src/events/streamHub.js'
import { TOPICS } from '../../src/events/topics.js'

const KEY = 'a-sufficiently-long-test-key'
const servers = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r) })))
})

async function listen({ isDraining } = {}) {
  const db = openDatabase(':memory:')
  await initSchema(db)
  const bus = new InMemoryEventBus()
  const app = createApp(db, { apiKey: KEY, eventBus: bus, isDraining })
  const server = http.createServer(app)
  servers.push(server)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { bus, hub: app.locals.streamHub, url: `http://127.0.0.1:${server.address().port}/api/events/stream` }
}

/** Open a stream and collect its text until `until(text)` is true. */
async function read(url, until, { headers = { 'X-API-Key': KEY } } = {}) {
  const res = await fetch(url, { headers })
  if (!res.ok) return { status: res.status, text: await res.text() }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  while (!until(text)) {
    const { value, done } = await reader.read()
    if (done) return { status: res.status, text, ended: true }
    text += decoder.decode(value, { stream: true })
  }
  reader.cancel().catch(() => {})
  return { status: res.status, text }
}

describe('GET /api/events/stream', () => {
  it('requires the API key, like every other /api route', async () => {
    const { url } = await listen()
    const res = await read(url, () => true, { headers: {} })
    expect(res.status).toBe(401)
  })

  it('delivers every event to every connected client', async () => {
    const { bus, url } = await listen()
    const connected = (t) => t.includes('event: connected')
    const got = (t) => t.includes('"aggregateId":"ord-9"')

    const a = fetch(url, { headers: { 'X-API-Key': KEY } })
    const b = fetch(url, { headers: { 'X-API-Key': KEY } })
    const [ra, rb] = await Promise.all([a, b])
    const readers = [ra, rb].map((r) => ({ reader: r.body.getReader(), text: '' }))
    const pump = async (c, until) => {
      const decoder = new TextDecoder()
      while (!until(c.text)) {
        const { value } = await c.reader.read()
        c.text += decoder.decode(value, { stream: true })
      }
    }
    await Promise.all(readers.map((c) => pump(c, connected)))

    await bus.publish(TOPICS.ORDERS_EVENTS, { id: 'e-1', aggregateId: 'ord-9' })
    await Promise.all(readers.map((c) => pump(c, got)))

    for (const c of readers) {
      expect(c.text).toMatch(/event: orders\.events\nid: e-1\ndata: \{"id":"e-1","aggregateId":"ord-9"\}/)
      c.reader.cancel().catch(() => {})
    }
  })

  it('answers 503 when no event bus is configured', async () => {
    const db = openDatabase(':memory:')
    await initSchema(db)
    const server = http.createServer(createApp(db))
    servers.push(server)
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/events/stream`)
    expect(res.status).toBe(503)
  })
})

describe('StreamHub', () => {
  it('subscribes once per topic for the whole process, however many clients connect', async () => {
    const bus = { subscribe: vi.fn(async () => () => {}) }
    const hub = new StreamHub({ eventBus: bus })

    await Promise.all([hub.start(), hub.start(), hub.start()])

    expect(bus.subscribe).toHaveBeenCalledTimes(STREAM_TOPICS.length)
    const groups = bus.subscribe.mock.calls.map(([, group]) => group)
    expect(new Set(groups).size).toBe(STREAM_TOPICS.length)
    expect(groups[0]).toMatch(/^stp-sse-/)
    await hub.close()
  })

  it('ends every stream once the process starts draining, so shutdown is not held open', () => {
    let draining = false
    const hub = new StreamHub({ eventBus: {}, isDraining: () => draining })
    const res = { end: vi.fn(), write: vi.fn(), writableLength: 0 }
    hub.add(res)

    hub.tick()
    expect(res.end).not.toHaveBeenCalled()
    draining = true
    hub.tick()
    expect(res.end).toHaveBeenCalledOnce()
    expect(hub.clients.size).toBe(0)
  })

  it('drops a client that has stopped reading instead of buffering for it forever', () => {
    const hub = new StreamHub({ eventBus: {}, logger: { warn() {} } })
    const slow = { end: vi.fn(), write: vi.fn(), writableLength: 5_000_000 }
    const fast = { end: vi.fn(), write: vi.fn(), writableLength: 0 }
    hub.add(slow)
    hub.add(fast)

    hub.broadcast(TOPICS.ORDERS_EVENTS, { id: 'x' })

    expect(slow.end).toHaveBeenCalledOnce()
    expect(slow.write).not.toHaveBeenCalled()
    expect(fast.write).toHaveBeenCalledOnce()
  })
})
