import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createQuestdbTickStore } from '../../src/ticks/questdbTickStore.js'
import { breakableQuestdb, describeQuestdb, openQuestdb } from './questdbHarness.js'

const logger = { warn() {} }
const fill = (executionId) => ({
  executionId, orderId: 'o-1', symbol: 'AAPL', side: 'BUY', quantity: 100, price: 101, arrivalPrice: 100, ts: new Date(Date.UTC(2026, 0, 5, 15)),
})

describeQuestdb('questdb tick store when the server fails', () => {
  let server
  let store
  beforeEach(async () => {
    server = await breakableQuestdb()
    store = openQuestdb({ url: server.url, connectTimeoutMs: 300, queryTimeoutMs: 1000 })
    // Slow to create tables is not what is being tested.
    await expect.poll(() => store.health(), { timeout: 10_000 }).toMatchObject({ status: 'healthy' })
    await store.appendFills([fill('a')])
  })
  afterEach(async () => {
    await store.close()
    await server.close()
  })
  const quantity = async () => (await store.costReport().catch(() => []))[0]?.quantity

  it('gives up on one that is stuck, then carries on, storing a repeated write once', async () => {
    server.freeze()
    const started = Date.now()
    await expect(store.appendFills([fill('b')])).rejects.toThrow(/timeout/i)
    await expect(store.costReport()).rejects.toThrow(/timeout/i)
    expect(await store.health()).toMatchObject({ status: 'unhealthy', type: 'questdb' })
    expect(Date.now() - started).toBeLessThan(5000)
    server.restore()
    await store.appendFills([fill('b')])
    await expect.poll(quantity, { timeout: 5000 }).toBe(200)
  })

  it('connects again by itself after the server stops and returns', async () => {
    server.cut()
    await expect(store.appendFills([fill('b')])).rejects.toThrow()
    await expect(store.costReport()).rejects.toThrow()
    server.restore()
    await store.appendFills([fill('b')])
    await expect.poll(quantity, { timeout: 5000 }).toBe(200)
  })

  it('closes promptly while the server is stuck', async () => {
    server.freeze()
    const stuck = createQuestdbTickStore({ url: server.url, connectTimeoutMs: 60_000, logger })
    const write = stuck.appendFills([fill('c')]).catch(() => {})
    const started = Date.now()
    await stuck.close()
    expect(Date.now() - started).toBeLessThan(3000)
    await server.close()
    await write
    server.restore()
  })
})

describe('questdb tick store with no server', () => {
  it('fails instead of waiting or crashing', async () => {
    const store = createQuestdbTickStore({ url: 'postgres://u:p@127.0.0.1:1/qdb', logger })
    await expect(store.appendFills([fill('a')])).rejects.toThrow()
    await expect(store.costReport()).rejects.toThrow()
    expect(await store.health()).toMatchObject({ status: 'unhealthy', type: 'questdb' })
    await store.close()
  })
})
