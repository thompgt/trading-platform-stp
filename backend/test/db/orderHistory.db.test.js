import { it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'

/** Enforced by the database (migrations/014), so tested against it, past the application code. */
describeDb('order history cannot be rewritten', () => {
  let db
  let orderId

  beforeAll(async () => {
    db = await freshDatabase()
    await seed(db.pg)
    const deps = { pg: db.pg, quotes: testQuotes(db.pg, { AAPL: 150 }), isOpen: alwaysOpen }
    const res = await request(createApp({}, deps)).post('/api/orders').send({
      clientOrderId: randomUUID(), accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'MARKET', quantity: 10,
    })
    orderId = res.body.order.id
    expect((await executeOrder(deps, orderId)).outcome).toBe('filled')
  })
  afterAll(() => db?.drop())

  it.each([
    ['order_events', 'order_id', `actor = 'someone else'`],
    ['executions', 'order_id', 'price = price + 1'],
  ])('refuses to update, delete or truncate %s', async (table, key, change) => {
    const rows = () => db.pg.query(`SELECT * FROM ${table} ORDER BY 1`)
    const before = await rows()
    expect(before.length).toBeGreaterThan(0)
    await expect(db.pg.query(`UPDATE ${table} SET ${change} WHERE ${key} = $1`, [orderId])).rejects.toThrow(/append-only/)
    await expect(db.pg.query(`DELETE FROM ${table} WHERE ${key} = $1`, [orderId])).rejects.toThrow(/append-only/)
    await expect(db.pg.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(/append-only/)
    expect(await rows()).toEqual(before)
  })
})
