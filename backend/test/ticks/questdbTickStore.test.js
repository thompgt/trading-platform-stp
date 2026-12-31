import { expect, it } from 'vitest'
import { openDatabase } from '../../src/db/duckdb.js'
import { createDuckdbTickStore } from '../../src/ticks/duckdbTickStore.js'
import { describeQuestdb, openQuestdb } from './questdbHarness.js'
import { describeTickStore } from './tickStoreContract.js'

const START = Date.UTC(2026, 0, 5, 15)
const fill = (executionId, overrides = {}) => ({
  executionId, orderId: 'o-1', symbol: 'AAPL', side: 'BUY', quantity: 100, price: 101, arrivalPrice: 100, ts: new Date(START), ...overrides,
})

describeQuestdb('on a real QuestDB', () => {
  describeTickStore('questdb', async () => openQuestdb())

  it('gives exactly the figures DuckDB does', async () => {
    let seed = 7
    const random = () => { seed = (seed * 48_271) % 2_147_483_647; return seed / 2_147_483_647 }
    const symbols = ['AAPL', 'IBM', 'BRK-B', 'BTC-USD']
    const time = () => new Date(START + Math.floor(random() * 100_000_000))
    const quotes = Array.from({ length: 3000 }, () => {
      const mid = 50 + random() * 500
      return { symbol: symbols[Math.floor(random() * 4)], ts: time(), bid: mid - random(), ask: mid + random(), source: 'synthetic' }
    })
    const fills = Array.from({ length: 1500 }, (_, i) => fill(`e-${i}`, {
      orderId: `o-${i % 200}`, symbol: symbols[i % 4], side: i % 200 % 3 ? 'BUY' : 'SELL', quantity: random() * 1000 + 0.001, price: 50 + random() * 500,
      arrivalPrice: i % 200 % 7 ? 100 + random() : null, vwap: random() > 0.3 ? 50 + random() * 500 : null, ts: time(),
    }))
    const db = openDatabase(':memory:')
    const reports = []
    for (const store of [createDuckdbTickStore(db), openQuestdb()]) {
      await store.appendQuotes(quotes)
      await store.appendFills(fills)
      reports.push(await store.costReport())
      await store.close()
    }
    await db.close()
    expect(reports[0]).toHaveLength(200)
    expect(reports[1]).toEqual(reports[0])
  }, 60_000)
})
