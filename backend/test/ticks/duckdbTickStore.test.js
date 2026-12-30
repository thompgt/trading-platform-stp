import { describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/duckdb.js'
import { createDuckdbTickStore } from '../../src/ticks/duckdbTickStore.js'
import { describeTickStore } from './tickStoreContract.js'

describeTickStore('duckdb', async () => {
  const db = openDatabase(':memory:')
  return { ...createDuckdbTickStore(db), close: () => db.close() }
})

describe('duckdb tick store', () => {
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
