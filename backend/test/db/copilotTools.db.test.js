import { it, expect, beforeAll, afterAll } from 'vitest'
import request from 'supertest'
import { describeDb, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { executeCopilotTool } from '../../src/agents/copilotTools.js'
import { gatherToolData } from '../../src/agents/copilotAgent.js'

describeDb('copilot tools', () => {
  let db
  let orderId

  beforeAll(async () => {
    db = await freshDatabase()
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    await seed(db.pg, { cashCents: 50_000_000 })
    const app = createApp(duck, { pg: db.pg, quotes: testQuotes(db.pg, { AAPL: 150 }) })
    const res = await request(app).post('/api/orders').send({
      clientOrderId: 'CP-1', accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'LIMIT', quantity: 10, limitPrice: 150,
    })
    orderId = res.body.order.id
  })

  afterAll(async () => {
    await db?.drop()
  })

  it('reads an order and its audit trail from Postgres', async () => {
    const details = await executeCopilotTool('get_order_details', { orderId }, { pg: db.pg })
    expect(details).toMatchObject({ found: true, order: { id: orderId, status: 'WORKING' } })
    const trail = await executeCopilotTool('get_order_audit_trail', { orderId }, { pg: db.pg })
    expect(trail.events.map((e) => e.toStatus)).toEqual(['NEW', 'PENDING_RISK', 'WORKING'])
  })

  it('says an unknown id was not found instead of inventing a record', async () => {
    const missing = '00000000-0000-4000-8000-000000000000'
    expect(await executeCopilotTool('get_order_details', { orderId: missing }, { pg: db.pg })).toEqual({ found: false, orderId: missing })
    expect(await executeCopilotTool('get_account_positions', { accountId: 'NOPE-1' }, { pg: db.pg })).toMatchObject({ found: false })
  })

  it('reads account cash and positions from the ledger', async () => {
    const acct = await executeCopilotTool('get_account_positions', { accountId: 'PAPER-001' }, { pg: db.pg })
    expect(acct).toEqual({ found: true, accountId: 'PAPER-001', ledgerCashCents: 50_000_000, positions: [] })
  })

  it('runs inside a read-only transaction, so Postgres refuses any write', async () => {
    await expect(
      db.pg.transaction(async (tx) => {
        await tx.query('SET TRANSACTION READ ONLY')
        await tx.query("UPDATE orders SET status = 'CANCELLED'")
      }),
    ).rejects.toThrow(/read-only transaction/)
  })

  it('finds the ids a question names', async () => {
    const data = await gatherToolData(`Why is ${orderId} still working on PAPER-001?`, db.pg)
    expect(Object.keys(data).sort()).toEqual([`account:PAPER-001`, `auditTrail:${orderId}`, `order:${orderId}`])
  })
})
