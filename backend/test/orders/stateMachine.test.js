import { describe, it, expect, vi } from 'vitest'
import {
  canTransition,
  transitionOrder,
  InvalidStateTransitionError,
  ConcurrentModificationError,
} from '../../src/orders/stateMachine.js'

function fakeTx({ updated = null } = {}) {
  const statements = []
  return {
    statements,
    query: vi.fn(async (sql, params) => {
      statements.push({ sql, params })
      if (sql.includes('INSERT INTO order_events')) return [{ sequence: 2 }]
      return [{ id: 'outbox-row' }]
    }),
    one: vi.fn(async (sql, params) => {
      statements.push({ sql, params })
      return updated
    }),
  }
}

const row = (status, version) => ({
  id: '00000000-0000-4000-8000-000000000001',
  client_order_id: 'c-1',
  account_id: 'PAPER-001',
  symbol: 'AAPL',
  side: 'BUY',
  order_type: 'LIMIT',
  time_in_force: 'DAY',
  quantity: '100',
  limit_price: '150000000',
  status,
  filled_quantity: '0',
  avg_fill_price: null,
  version,
  created_at: new Date('2026-01-02T00:00:00Z'),
  updated_at: new Date('2026-01-02T00:00:00Z'),
})

describe('order state machine', () => {
  it('allows only the documented transitions', () => {
    expect(canTransition('NEW', 'PENDING_RISK')).toBe(true)
    expect(canTransition('PENDING_RISK', 'WORKING')).toBe(true)
    expect(canTransition('WORKING', 'PARTIALLY_FILLED')).toBe(true)
    expect(canTransition('FILLED', 'ALLOCATED')).toBe(true)
    expect(canTransition('ALLOCATED', 'SETTLED')).toBe(true)

    expect(canTransition('NEW', 'SETTLED')).toBe(false)
    expect(canTransition('SETTLED', 'WORKING')).toBe(false)
    expect(canTransition('REJECTED', 'WORKING')).toBe(false)
    expect(canTransition('CANCELLED', 'WORKING')).toBe(false)
    expect(canTransition('UNKNOWN', 'NEW')).toBe(false)
  })

  it('updates on the version it read, then appends the event and the outbox row', async () => {
    const tx = fakeTx({ updated: row('PENDING_RISK', 2) })

    const updated = await transitionOrder(tx, row('NEW', 1), 'PENDING_RISK', { actor: 'pre-trade-risk' })

    expect(updated.version).toBe(2)
    const [update, event, outbox] = tx.statements
    expect(update.sql).toMatch(/WHERE id = \$2 AND version = \$3/)
    expect(update.params).toEqual(['PENDING_RISK', row('NEW', 1).id, 1])
    expect(event.sql).toMatch(/INSERT INTO order_events/)
    expect(event.params.slice(1, 4)).toEqual(['ORDER_PENDING_RISK', 'NEW', 'PENDING_RISK'])
    expect(outbox.sql).toMatch(/INSERT INTO outbox_events/)
    const envelope = JSON.parse(outbox.params[5])
    expect(envelope.payload.order).toMatchObject({ status: 'PENDING_RISK', limitPrice: 150, quantity: 100 })
  })

  it('refuses an illegal transition before touching the database', async () => {
    const tx = fakeTx()
    await expect(transitionOrder(tx, row('SETTLED', 5), 'WORKING', { actor: 't' })).rejects.toBeInstanceOf(
      InvalidStateTransitionError,
    )
    expect(tx.statements).toHaveLength(0)
  })

  it('reports a lost update as a 409 instead of overwriting it', async () => {
    const tx = fakeTx({ updated: null })
    const err = await transitionOrder(tx, row('NEW', 1), 'PENDING_RISK', { actor: 't' }).catch((e) => e)
    expect(err).toBeInstanceOf(ConcurrentModificationError)
    expect(err.status).toBe(409)
  })
})
