import { describe, it, expect } from 'vitest'
import request from 'supertest'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'

// The write path's SQL is covered against a real database in test/db/orders.db.test.js.
// These cover what holds without one.
describe('orders routes without Postgres', () => {
  async function app() {
    const db = openDatabase(':memory:')
    await initSchema(db)
    return createApp(db)
  }

  it('answers 503 rather than keeping orders in process memory', async () => {
    const res = await request(await app()).get('/api/orders')
    expect(res.status).toBe(503)
    expect(res.body.kind).toBe('unavailable')
  })

  it('still answers 503 for a submission, before doing anything with it', async () => {
    const res = await request(await app()).post('/api/orders').send({})
    expect(res.status).toBe(503)
  })
})

describe('order request validation', () => {
  it('is checked by the request schemas', async () => {
    const { createOrderBody } = await import('../../src/schemas/requests.js')
    const valid = {
      clientOrderId: 'c-1',
      accountId: 'PAPER-001',
      symbol: 'aapl',
      side: 'BUY',
      orderType: 'LIMIT',
      quantity: 10,
      limitPrice: 150.25,
    }
    expect(createOrderBody.parse(valid).symbol).toBe('AAPL')
    expect(createOrderBody.safeParse({ ...valid, quantity: 1.5 }).success).toBe(false)
    expect(createOrderBody.safeParse({ ...valid, limitPrice: undefined }).success).toBe(false)
    expect(createOrderBody.safeParse({ ...valid, orderType: 'MARKET' }).success).toBe(false)
    expect(createOrderBody.safeParse({ ...valid, limitPrice: 1.0000001 }).success).toBe(false)
  })
})
