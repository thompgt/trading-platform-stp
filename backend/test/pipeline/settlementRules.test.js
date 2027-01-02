import { describe, expect, it } from 'vitest'
import { planTrade } from '../../src/books/booking.js'
import {
  bookingAmounts, cashShortfall, deliveryShortfall, exchangeAmounts, netCashOf, nextSettlementStep, orderProgress, settlementDates,
} from '../../src/pipeline/settlementRules.js'
import { ACCOUNTS } from '../../src/posttrade/ledger.js'

const share = { symbol: 'AAPL', assetClass: 'EQUITY', multiplier: 1 }
const future = { symbol: 'ESH6', assetClass: 'FUTURE', multiplier: 50 }
const option = { symbol: 'AAPL260116C', assetClass: 'OPTION', multiplier: 100 }
const sum = (amounts) => Object.values(amounts).reduce((a, b) => a + b, 0)

describe('what to do with a fill', () => {
  const today = '2026-01-06'
  const row = (status, overrides) => ({ status, booked: true, settle_on: today, ...overrides })

  it('books one it has never seen', () => expect(nextSettlementStep(null, { today })).toBe('BOOK'))

  it('never settles one twice, even when asked to retry', () => {
    expect(nextSettlementStep(row('SETTLED'), { today })).toBe('SKIP')
    expect(nextSettlementStep(row('SETTLED'), { today, retry: true })).toBe('SKIP')
  })

  it('waits for the settlement date, and not a day longer', () => {
    expect(nextSettlementStep(row('PENDING', { settle_on: '2026-01-07' }), { today })).toBe('SKIP')
    expect(nextSettlementStep(row('PENDING'), { today })).toBe('EXCHANGE_CASH')
    expect(nextSettlementStep(row('PENDING', { settle_on: '2026-01-05' }), { today })).toBe('EXCHANGE_CASH')
  })

  it('leaves a failed one for a person, then resumes where it stopped', () => {
    expect(nextSettlementStep(row('FAILED'), { today })).toBe('SKIP')
    expect(nextSettlementStep(row('FAILED'), { today, retry: true })).toBe('EXCHANGE_CASH')
    expect(nextSettlementStep(row('FAILED', { booked: false }), { today, retry: true })).toBe('BOOK')
  })
})

describe('when a trade settles', () => {
  const dates = (executedAt, settlementDays, instrument = share) => settlementDates({ executedAt: new Date(executedAt), settlementDays, instrument })

  it('is the trade date on a same-day account', () => {
    expect(dates('2026-01-05T15:00:00Z', 0)).toEqual({ tradeDate: '2026-01-05', sameDay: true, settleOn: '2026-01-05' })
  })

  it('is the next business day at T+1, over a weekend and a holiday', () => {
    expect(dates('2026-01-05T15:00:00Z', 1)).toEqual({ tradeDate: '2026-01-05', sameDay: false, settleOn: '2026-01-06' })
    // Friday before Martin Luther King Day.
    expect(dates('2026-01-16T15:00:00Z', 1).settleOn).toBe('2026-01-20')
  })

  it('goes by the date in New York, not in UTC', () => {
    expect(dates('2026-01-06T00:30:00Z', 1)).toMatchObject({ tradeDate: '2026-01-05', settleOn: '2026-01-06' })
  })

  it('is the same day for a margined contract on any account', () => {
    expect(dates('2026-01-05T15:00:00Z', 1, future)).toMatchObject({ sameDay: true, settleOn: '2026-01-05' })
  })
})

describe('what stops a settlement', () => {
  it('is selling shares the account does not hold', () => {
    const sale = { side: 'SELL', instrument: share, quantity: 100 }
    expect(deliveryShortfall({ ...sale, heldQuantity: 99 })).toEqual({ breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_SECURITIES', heldQuantity: 99 })
    expect(deliveryShortfall({ ...sale, heldQuantity: 100 })).toBeNull()
    expect(deliveryShortfall({ ...sale, side: 'BUY', heldQuantity: 0 })).toBeNull()
    expect(deliveryShortfall({ ...sale, instrument: option, heldQuantity: 0 })).toBeNull() // may be written
  })

  it('is owing more cash than there is, to the cent', () => {
    expect(cashShortfall(-10_001, 10_000)).toEqual({ breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS', requiredCashCents: 10_001, availableCashCents: 10_000 })
    expect(cashShortfall(-10_000, 10_000)).toBeNull()
    expect(cashShortfall(5_000, -1)).toBeNull() // money coming in needs none
  })
})

describe('the entries a trade makes', () => {
  const fees = { commissionCents: 100, regulatoryCents: 42 }
  const flat = { quantity: 0, costCents: 0 }
  const buy = planTrade({ instrument: share, side: 'BUY', quantity: 100, price: 150, fees, position: flat, lots: [] })
  const sell = planTrade({
    instrument: share, side: 'SELL', quantity: 100, price: 160, fees,
    position: { quantity: 100, costCents: 1_500_000 }, lots: [{ id: 'a', remaining: 100, costCents: 1_500_000, feeCents: 0 }],
  })

  it.each([['a buy', buy, ACCOUNTS.CASH_PAYABLE], ['a sale', sell, ACCOUNTS.CASH_RECEIVABLE]])('balance for %s, and clear what was owed on settlement', (_name, plan, owed) => {
    const sameDay = bookingAmounts(plan, { sameDay: true })
    const booked = bookingAmounts(plan, { sameDay: false })
    const exchanged = exchangeAmounts(plan.cashCents)
    for (const amounts of [sameDay, booked, exchanged]) expect(sum(amounts)).toBe(0)

    expect(booked).not.toHaveProperty(ACCOUNTS.CASH)
    expect(booked[owed]).toBe(plan.cashCents)
    expect(booked[owed] + exchanged[owed]).toBe(0)
    // T+1 ends exactly where same-day settlement does.
    const total = { ...booked }
    for (const [code, cents] of Object.entries(exchanged)) total[code] = (total[code] ?? 0) + cents
    expect(total).toEqual({ ...sameDay, [owed]: 0 })
  })

  it('states net cash positive the usual way round for the side', () => {
    expect(netCashOf({ side: 'BUY', instrument: share, cashCents: buy.cashCents })).toBe(1_500_142)
    expect(netCashOf({ side: 'SELL', instrument: share, cashCents: sell.cashCents })).toBe(1_599_858)
    expect(netCashOf({ side: 'BUY', instrument: future, cashCents: -450 })).toBe(-450)
  })
})

describe('an order as its fills settle', () => {
  const progress = (status, attempted, settled) => orderProgress(status, { fills: 3, attempted, settled })

  it('is allocated once every fill is, and settled once every fill has', () => {
    expect(progress('FILLED', 2, 2)).toEqual([])
    expect(progress('FILLED', 3, 2)).toEqual(['ALLOCATED'])
    expect(progress('FILLED', 3, 3)).toEqual(['ALLOCATED', 'SETTLED'])
    expect(progress('ALLOCATED', 3, 3)).toEqual(['SETTLED'])
    expect(progress('ALLOCATED', 3, 2)).toEqual([])
  })

  it('does not move while it is still filling or has ended', () => {
    for (const status of ['WORKING', 'PARTIALLY_FILLED', 'CANCELLED', 'SETTLED']) expect(progress(status, 3, 3)).toEqual([])
  })
})
