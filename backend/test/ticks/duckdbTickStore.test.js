import { describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/duckdb.js'
import { createDuckdbTickStore } from '../../src/ticks/duckdbTickStore.js'
import { describeTickStore } from './tickStoreContract.js'

describeTickStore('duckdb', async () => {
  const db = openDatabase(':memory:')
  return { ...createDuckdbTickStore(db), close: () => db.close() }
})

describe('duckdb tick store', () => {
  it('upgrades a table made before fills had a VWAP, keeping its rows', async () => {
    const db = openDatabase(':memory:')
    await db.run(`CREATE TABLE tick_fills (execution_id VARCHAR PRIMARY KEY, order_id VARCHAR NOT NULL, symbol VARCHAR NOT NULL,
      side VARCHAR NOT NULL, quantity DECIMAL(19,8) NOT NULL, price DECIMAL(18,6) NOT NULL, arrival_price DECIMAL(18,6), ts TIMESTAMP NOT NULL)`)
    await db.run("INSERT INTO tick_fills VALUES ('old', 'o-1', 'AAPL', 'BUY', 100, 101, 100, TIMESTAMP '2026-01-05 15:00:00')")
    const fill = { executionId: 'new', orderId: 'o-1', symbol: 'AAPL', side: 'BUY', quantity: 100, price: 101, arrivalPrice: 100, ts: new Date(), vwap: 100 }
    for (const store of [createDuckdbTickStore(db), createDuckdbTickStore(db)]) await store.appendFills([fill])
    expect((await createDuckdbTickStore(db).costReport())[0]).toMatchObject({ quantity: 200, vwapQuantity: 100, avgVwap: 100 })
    await db.close()
  })

  it('says it is unhealthy when the database fails, and recovers with it', async () => {
    const db = openDatabase(':memory:')
    let down = true
    const store = createDuckdbTickStore({ ...db, run: (...args) => (down ? Promise.reject(new Error('disk full')) : db.run(...args)) })
    expect(await store.health()).toMatchObject({ status: 'unhealthy', error: 'disk full' })
    down = false
    expect((await store.health()).status).toBe('healthy')
    await db.close()
  })
})
