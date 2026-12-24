import { describe, it, expect, beforeEach, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { diagnoseOpsBreak } from '../../src/agents/opsAgent.js'
import { searchRunbooks } from '../../src/agents/rag/runbookIndex.js'

describe('searchRunbooks', () => {
  it('ranks the exact category first, then by matching words', () => {
    expect(searchRunbooks('insufficient cash', 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS')[0].id).toBe('RBK-001')
    expect(searchRunbooks('custodian statement')[0].id).toBe('RBK-004')
  })

  it('returns nothing when nothing matches, rather than every runbook', () => {
    expect(searchRunbooks('zebra', 'NO_SUCH_CATEGORY')).toEqual([])
  })
})

describe('diagnoseOpsBreak', () => {
  const shortfall = { id: 'brk-1', breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS', symbol: 'AAPL', reportedBy: 'maker' }

  it('without a model, returns the matching runbook labelled as such, never as an AI reading', async () => {
    const d = await diagnoseOpsBreak(shortfall, { useLlm: false })
    expect(d).toMatchObject({
      breakId: 'brk-1',
      source: 'runbook',
      proposedAction: 'SWEEP_FUNDS',
      requiresApproval: true,
      status: 'PENDING_APPROVAL',
    })
    expect(d.runbookReference).toMatch(/^RBK-001/)
  })

  it('escalates a break no runbook covers', async () => {
    const d = await diagnoseOpsBreak({ id: 'b', breakType: 'SOMETHING_NEW' }, { useLlm: false })
    expect(d.proposedAction).toBe('ESCALATE_MANUAL')
  })

  it('does not borrow the runbook of another type that shares a word', async () => {
    const d = await diagnoseOpsBreak({ id: 'b', breakType: 'UNRECOGNISED_BREAK' }, { useLlm: false })
    expect(d.runbookReference).toMatch(/^RBK-GENERIC/)
  })

  it('with a model, validates its answer and still only proposes', async () => {
    const reply = { rootCause: 'A wire landed after the cut-off.', severity: 'medium', proposedAction: 'SWEEP_FUNDS', actionRationale: 'Runbook RBK-001 says sweep from repo.' }
    const client = { chat: { completions: { create: vi.fn(async () => ({ choices: [{ message: { content: JSON.stringify(reply) } }] })) } } }
    const d = await diagnoseOpsBreak(shortfall, { useLlm: true, client })
    expect(d).toMatchObject({ source: 'llm', proposedAction: 'SWEEP_FUNDS', status: 'PENDING_APPROVAL' })
  })
})

describe('/api/ops/breaks', () => {
  let app
  beforeEach(async () => {
    const db = openDatabase(':memory:')
    await initSchema(db)
    app = createApp(db)
  })

  const report = (body = {}) =>
    request(app).post('/api/ops/breaks').send({ id: 'brk-1', breakType: 'SSI_MISMATCH', reportedBy: 'maker', ...body })

  it('records a break with its proposal, waiting for a decision', async () => {
    const res = await report()
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ status: 'PENDING_APPROVAL', diagnosis: { proposedAction: 'AMEND_SSI' } })
    expect((await request(app).get('/api/ops/breaks')).body.breaks).toHaveLength(1)
  })

  it('rejects a malformed break and a duplicate id', async () => {
    expect((await request(app).post('/api/ops/breaks').send({ id: 'x' })).status).toBe(400)
    await report()
    expect((await report()).status).toBe(409)
  })

  it('will not let the reporter sign off their own break (maker-checker)', async () => {
    await report()
    const res = await request(app).post('/api/ops/breaks/brk-1/decision').send({ decision: 'APPROVE', officerId: 'maker' })
    expect(res.status).toBe(403)
    expect(res.body.kind).toBe('same_maker_checker')
  })

  it('records a second officer decision once, and only once', async () => {
    await report()
    const ok = await request(app).post('/api/ops/breaks/brk-1/decision').send({ decision: 'APPROVE', officerId: 'checker', notes: 'DTCC record verified' })
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ status: 'APPROVED', decision: { decidedBy: 'checker', action: 'AMEND_SSI' } })

    const again = await request(app).post('/api/ops/breaks/brk-1/decision').send({ decision: 'REJECT', officerId: 'other' })
    expect(again.status).toBe(409)
    expect((await request(app).post('/api/ops/breaks/nope/decision').send({ decision: 'REJECT', officerId: 'c' })).status).toBe(404)
  })
})
