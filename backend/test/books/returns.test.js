import { describe, it, expect } from 'vitest'
import { benchmarkGrowth, computeReturns } from '../../src/books/returns.js'

const at = (date, equity, deposits) => ({ date, equityCents: equity, netDepositsCents: deposits })
const opening = (date) => at(date, 0, 0)

describe('computeReturns', () => {
  it('does not count a deposit as a gain', () => {
    const r = computeReturns([at('2026-01-05', 1000, 1000), at('2026-01-06', 2000, 2000)], opening('2026-01-05'))
    expect(r.timeWeighted.pct).toBeCloseTo(0)
    expect(r.moneyWeighted.pct).toBeCloseTo(0)
  })

  it('separates what the portfolio did from when the money arrived', () => {
    // Up 10% on 1,000, then 9,000 more arrives and it falls 10%.
    const r = computeReturns([at('2026-01-05', 1000, 1000), at('2026-01-06', 1100, 1000), at('2026-01-07', 9090, 10_000)], opening('2026-01-05'))
    expect(r.timeWeighted.pct).toBeCloseTo(-1) // 1.1 x 0.9
    expect(r.moneyWeighted.pct).toBeLessThan(-9) // most of the money saw only the fall
  })

  it('annualises only from a full year', () => {
    const year = computeReturns([at('2024-01-01', 1000, 1000), at('2025-12-31', 1210, 1000)], opening('2024-01-01'))
    expect(year.timeWeighted.pct).toBeCloseTo(21)
    expect(year.timeWeighted.annualisedPct).toBeCloseTo(10)
    expect(year.moneyWeighted.annualisedPct).toBeCloseTo(10)
    expect(computeReturns([at('2026-01-05', 1000, 1000), at('2026-02-05', 1210, 1000)], opening('2026-01-05')).timeWeighted.annualisedPct).toBeNull()
  })

  it('measures a period from a snapshot, and handles withdrawals', () => {
    const r = computeReturns([at('2026-02-02', 600, 500), at('2026-02-03', 660, 500)], at('2026-02-01', 1100, 1000))
    expect(r.timeWeighted.pct).toBeCloseTo(10)
    expect(r.moneyWeighted.pct).toBeGreaterThan(9)
  })

  it('copes with an empty account and with a total loss', () => {
    expect(computeReturns([at('2026-01-05', 0, 0)], opening('2026-01-05')).moneyWeighted.pct).toBeNull()
    expect(computeReturns([at('2026-01-05', 100, 100), at('2026-01-06', 0, 100)], opening('2026-01-05')).timeWeighted.pct).toBeCloseTo(-100)
  })
})

describe('benchmarkGrowth', () => {
  const bars = [['2026-01-02', 100], ['2026-01-05', 110], ['2026-01-06', 121]].map(([ts, close]) => ({ ts: `${ts}T00:00:00Z`, close }))
  it('starts from the close before the first day and carries prices over gaps', () => {
    expect(benchmarkGrowth(bars, ['2026-01-05', '2026-01-05', '2026-01-08'])).toEqual([1, 1.1, 1.21])
  })
  it('starts from the day itself when the portfolio does', () => {
    expect(benchmarkGrowth(bars, ['2026-01-05', '2026-01-06'], { includeFirstDay: false })[1]).toBeCloseTo(1.1)
  })
  it('says nothing when it has no price to start from', () => {
    expect(benchmarkGrowth(bars, ['2026-01-02', '2026-01-05'])).toEqual([null, null])
  })
})
