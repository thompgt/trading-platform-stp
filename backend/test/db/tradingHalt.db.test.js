import { it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, noOrderLimits, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'

describeDb('kill switch', () => {
  let db
  let app
  let prices
  let deps

  beforeEach(async () => {
    db = await freshDatabase()
    prices = { AAPL: 150 }
    await seed(db.pg)
    deps = { pg: db.pg, quotes: testQuotes(db.pg, prices), isOpen: alwaysOpen }
    app = createApp({}, { ...deps, orderLimits: noOrderLimits })
  })
  afterEach(() => db?.drop())

  const send = (overrides = {}) =>
    request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), allowDuplicate: true, accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY',
      orderType: 'LIMIT', quantity: 100, limitPrice: 140, timeInForce: 'GTC', ...overrides,
    })
  const halt = (reason = 'bad prices') => request(app).post('/api/trading/halt').send({ reason })
  const statuses = async () => (await db.pg.query('SELECT status FROM orders ORDER BY created_at')).map((r) => r.status)

  it('cancels every open order, refuses new ones and amendments, and says so until resumed', async () => {
    const { id } = (await send()).body.order
    await send()
    expect((await halt()).body.halt).toMatchObject({ reason: 'bad prices', cancelledOrders: 2, resumedAt: null })
    expect(await statuses()).toEqual(['CANCELLED', 'CANCELLED'])
    const { events } = (await request(app).get(`/api/orders/${id}/events`)).body
    expect(events.at(-1).payload.reason).toBe('Trading halted: bad prices')

    const refused = await send()
    expect(refused.status).toBe(422)
    expect(refused.body.error).toBe('Trading is stopped: bad prices')
    expect((await request(app).get('/api/trading')).body.halt.reason).toBe('bad prices')

    await request(app).post('/api/trading/resume').expect(200)
    expect((await send()).status).toBe(201)
    expect((await request(app).get('/api/trading')).body.halt).toBeNull()
    await request(app).post('/api/trading/resume').expect(409)
  })

  it('can be pressed twice, keeping the first record', async () => {
    const [a, b] = await Promise.all([halt('one'), halt('two')])
    expect(a.body.halt.id).toBe(b.body.halt.id)
    await request(app).post('/api/trading/halt').send({}).expect(400)
  })

  it('leaves no order working when orders race the switch', async () => {
    const results = await Promise.all([...Array.from({ length: 4 }, () => send()), halt(), ...Array.from({ length: 4 }, () => send())])
    expect(results.every((r) => [200, 201, 422].includes(r.status))).toBe(true)
    expect((await statuses()).filter((s) => !['CANCELLED', 'REJECTED'].includes(s))).toEqual([])
  })

  it('settles what had already filled', async () => {
    prices.AAPL = { price: 140, volume: 400, barTs: new Date('2026-01-05T00:00:00Z') }
    const { id } = (await send()).body.order
    const { executionIds } = await executeOrder(deps, id)
    await halt()
    for (const e of executionIds) expect((await settleExecution(deps, e)).status).toBe('SETTLED')
    expect((await db.pg.one('SELECT quantity FROM positions')).quantity).toBe('40.00000000')
    expect(await statuses()).toEqual(['CANCELLED'])
  })
})
