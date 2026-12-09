import { describe, it, expect } from 'vitest'
import { processRealtimeSettlement } from '../../src/posttrade/realtimeSettlement.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { TOPICS } from '../../src/events/topics.js'
import { CHART_OF_ACCOUNTS } from '../../src/posttrade/ledger.js'

describe('Real-Time Settlement & Ledger Integration', () => {
  it('settles a BUY execution fill with balanced double-entry lines', async () => {
    const bus = new InMemoryEventBus()
    const books = {
      cashCents: 10_000_000, // $100,000.00
      positions: {},
    }

    const fill = {
      orderId: 'ord-101',
      venueExecId: 'VEX-1',
      symbol: 'AAPL',
      side: 'BUY',
      quantity: 100,
      price: 150.0, // notional $15,000 = 1,500,000 cents
    }

    const res = await processRealtimeSettlement(fill, books, { eventBus: bus })

    expect(res.status).toBe('SETTLED')
    expect(res.settlement.symbol).toBe('AAPL')
    expect(res.settlement.notionalCents).toBe(1500000)
    expect(res.settlement.feeCents).toBe(750) // 0.05% of 1,500,000
    expect(res.settlement.netCashCents).toBe(1500750)

    // Check double-entry invariant: Sum(Debits) === Sum(Credits)
    const lines = res.settlement.journalLines
    const totalDebits = lines.reduce((s, l) => s + l.debitCents, 0)
    const totalCredits = lines.reduce((s, l) => s + l.creditCents, 0)
    expect(totalDebits).toBe(totalCredits)

    // Check account position & cash update
    expect(books.positions['AAPL']).toBe(100)
    expect(books.cashCents).toBe(10000000 - 1500750)

    // Check event bus published SETTLEMENT_SETTLED
    const events = bus.getHistory(TOPICS.SETTLEMENT_EVENTS)
    expect(events.length).toBe(1)
    expect(events[0].event.eventType).toBe('SETTLEMENT_SETTLED')
  })

  it('fails settlement and emits ops break when cash is insufficient', async () => {
    const bus = new InMemoryEventBus()
    const books = {
      cashCents: 50_000, // $500, insufficient for $15,000 buy
      positions: {},
    }

    const fill = {
      orderId: 'ord-102',
      venueExecId: 'VEX-2',
      symbol: 'TSLA',
      side: 'BUY',
      quantity: 100,
      price: 250.0,
    }

    const res = await processRealtimeSettlement(fill, books, { eventBus: bus })

    expect(res.status).toBe('FAILED')
    expect(res.break).toBeDefined()
    expect(res.break.breakType).toBe('SETTLEMENT_FAIL_INSUFFICIENT_FUNDS')

    // Verifies break was published to both SETTLEMENT_EVENTS and OPS_BREAKS
    expect(bus.getHistory(TOPICS.SETTLEMENT_EVENTS).length).toBe(1)
    expect(bus.getHistory(TOPICS.OPS_BREAKS).length).toBe(1)
  })

  it('posts a SELL to chart-of-accounts codes, balanced, crediting securities at notional', async () => {
    const books = { cashCents: 0, positions: { AAPL: 100 } }
    const fill = { orderId: 'ord-2', venueExecId: 'VEX-2', symbol: 'AAPL', side: 'SELL', quantity: 100, price: 150 }

    const { settlement } = await processRealtimeSettlement(fill, books)

    const codes = new Set(CHART_OF_ACCOUNTS.map((a) => a.code))
    for (const line of settlement.journalLines) expect(codes.has(line.account)).toBe(true)
    const debits = settlement.journalLines.reduce((s, l) => s + l.debitCents, 0)
    const credits = settlement.journalLines.reduce((s, l) => s + l.creditCents, 0)
    expect(debits).toBe(credits)
    expect(books.cashCents).toBe(1_500_000 - 750)
    expect(books.positions.AAPL).toBe(0)
  })
})
