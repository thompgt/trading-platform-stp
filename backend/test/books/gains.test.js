import { describe, it, expect } from 'vitest'
import { capitalGains } from '../../src/books/gains.js'

const lot = (id, openedOn, quantity, extra = {}) => ({ id, symbol: 'AAPL', assetClass: 'EQUITY', openedOn, quantity, orderId: id, ...extra })
const close = (lotId, closedOn, quantity, proceedsCents, costCents, feeCents = 0) =>
  ({ lotId, closedOn, quantity, proceedsCents, costCents, feeCents, reason: 'TRADE' })

describe('capitalGains', () => {
  it('splits short from long term on the calendar anniversary, with fees in the basis', () => {
    const lots = [lot('a', '2025-03-03', 200)]
    const { sales, shortTermCents, longTermCents } = capitalGains(lots, [
      close('a', '2026-03-03', 100, 12_000, 10_000, 50), close('a', '2026-03-04', 100, 13_000, 10_000, 50),
    ])
    expect(sales.map((s) => s.term)).toEqual(['SHORT', 'LONG'])
    expect([shortTermCents, longTermCents]).toEqual([1950, 2950])
  })

  it('disallows a loss when the shares are bought back within 30 days, and moves it to their cost', () => {
    const lots = [lot('a', '2026-01-05', 100), lot('b', '2026-02-20', 100)]
    const report = capitalGains(lots, [close('a', '2026-02-02', 100, 8_000, 10_000), close('b', '2026-06-01', 100, 9_000, 8_500)])
    expect(report.sales[0]).toMatchObject({ gainCents: -2000, disallowedCents: 2000, taxableCents: 0 })
    expect(report.sales[1]).toMatchObject({ basisCents: 10_500, gainCents: -1500, taxableCents: -1500 })
    // Nothing is lost overall, only deferred.
    expect(report.taxableCents).toBe(-1500)
  })

  it('disallows only the part that was replaced, and only within the window', () => {
    const partial = capitalGains([lot('a', '2026-01-05', 100), lot('b', '2026-02-20', 25)], [close('a', '2026-02-02', 100, 8_000, 10_000)])
    expect(partial.disallowedCents).toBe(500)
    const late = capitalGains([lot('a', '2026-01-05', 100), lot('b', '2026-03-05', 100)], [close('a', '2026-02-02', 100, 8_000, 10_000)])
    expect(late.disallowedCents).toBe(0)
  })

  it('counts a purchase in the 30 days before the sale, but not another fill of the same order', () => {
    const sale = [close('a', '2026-02-02', 100, 8_000, 10_000)]
    expect(capitalGains([lot('a', '2025-06-02', 100), lot('b', '2026-01-20', 100)], sale).disallowedCents).toBe(2000)
    const fills = [lot('a', '2026-01-20', 100, { orderId: 'o' }), lot('b', '2026-01-20', 100, { orderId: 'o' })]
    expect(capitalGains(fills, sale).disallowedCents).toBe(0)
  })

  it('uses each replacement share once, and carries the holding period over', () => {
    const lots = [lot('a', '2025-01-06', 100), lot('b', '2025-01-06', 100), lot('c', '2026-01-10', 100)]
    const report = capitalGains(lots, [
      close('a', '2026-01-08', 100, 8_000, 10_000), close('b', '2026-01-08', 100, 8_000, 10_000), close('c', '2026-03-02', 100, 9_000, 8_000),
    ])
    expect(report.disallowedCents).toBe(2000)
    expect(report.sales.at(-1)).toMatchObject({ basisCents: 10_000, term: 'LONG' })
  })

  it('leaves crypto and written options out of wash sales, and written options short term', () => {
    const coin = { symbol: 'BTC-USD', assetClass: 'CRYPTO' }
    expect(capitalGains([lot('a', '2026-01-05', 1, coin), lot('b', '2026-01-10', 1, coin)], [close('a', '2026-01-09', 1, 80, 100)]).disallowedCents).toBe(0)
    const option = { symbol: 'AAPL270115C00150000', assetClass: 'OPTION' }
    const [sale] = capitalGains([lot('a', '2025-01-06', -1, option)], [close('a', '2026-06-01', 1, 50_000, 20_000)]).sales
    expect(sale).toMatchObject({ gainCents: 30_000, term: 'SHORT' })
  })

  it('matches shares across a split, and reports one year at a time', () => {
    // 100 sold at a loss before a 4-for-1; 200 new shares bought after it replace half of them.
    const lots = [lot('a', '2026-01-05', 400), lot('b', '2026-02-20', 200)]
    const sale = [close('a', '2026-02-02', 100, 8_000, 10_000)]
    const splits = [{ symbol: 'AAPL', exDate: '2026-02-10', ratio: 4 }]
    expect(capitalGains(lots, sale, { splits }).sales[0]).toMatchObject({ quantity: 100, disallowedCents: 1000 })
    expect(capitalGains(lots, sale, { splits, year: 2025 }).sales).toEqual([])
  })
})
