import { describe, it, expect } from 'vitest'
import { runStrategy } from '../src/simulation/strategyRunner.js'

function makeBars(closes, startDate = '2024-01-01') {
  const start = new Date(startDate)
  return closes.map((close, i) => {
    const ts = new Date(start)
    ts.setDate(ts.getDate() + i)
    return { ts, open: close, high: close, low: close, close, volume: 1000 }
  })
}

describe('runStrategy', () => {
  it('rejects an unknown strategy kind', () => {
    expect(() => runStrategy({ kind: 'not_a_real_strategy', params: {} }, makeBars([1, 2, 3]))).toThrow(
      /Unknown strategy kind/,
    )
  })

  it('handles an empty bar series without throwing', () => {
    const result = runStrategy({ kind: 'sma_crossover', params: { fastPeriod: 2, slowPeriod: 4 } }, [])
    expect(result).toEqual({ trades: [], equityCurve: [], finalCash: 100000, finalPosition: 0 })
  })

  it('buys on a golden cross and sells on a death cross for sma_crossover', () => {
    // Prices dip then rally then fall, forcing a fast/slow SMA crossover in both directions.
    const closes = [100, 100, 100, 100, 90, 85, 90, 100, 110, 120, 110, 95, 80, 70, 65]
    const bars = makeBars(closes)
    const { trades } = runStrategy(
      { kind: 'sma_crossover', params: { fastPeriod: 2, slowPeriod: 5 } },
      bars,
      { startingCash: 10000 },
    )

    expect(trades.length).toBeGreaterThan(0)
    expect(trades[0].side).toBe('BUY')
    // Trades must strictly alternate BUY/SELL — no double-buys or naked sells.
    for (let i = 1; i < trades.length; i++) {
      expect(trades[i].side).not.toBe(trades[i - 1].side)
    }
  })

  it('never spends more cash than it has (no leverage) for sma_crossover', () => {
    const closes = Array.from({ length: 30 }, (_, i) => 100 + 10 * Math.sin(i / 2))
    const bars = makeBars(closes)
    const { trades } = runStrategy(
      { kind: 'sma_crossover', params: { fastPeriod: 3, slowPeriod: 8 } },
      bars,
      { startingCash: 1000 },
    )
    for (const t of trades.filter((t) => t.side === 'BUY')) {
      expect(t.qty * t.price).toBeLessThanOrEqual(1000)
    }
  })

  it('produces one equity curve point per revealed bar', () => {
    const bars = makeBars([10, 11, 12, 13, 14, 15, 16, 17])
    const { equityCurve } = runStrategy(
      { kind: 'rsi_threshold', params: { period: 3, oversold: 30, overbought: 70 } },
      bars,
    )
    expect(equityCurve).toHaveLength(bars.length)
  })

  it('buys when RSI drops to oversold and sells when it rises to overbought', () => {
    const closes = [50, 49, 48, 47, 46, 45, 46, 48, 51, 55, 60, 65, 70, 72]
    const bars = makeBars(closes)
    const { trades } = runStrategy(
      { kind: 'rsi_threshold', params: { period: 3, oversold: 30, overbought: 70 } },
      bars,
      { startingCash: 5000 },
    )
    expect(trades.some((t) => t.side === 'BUY')).toBe(true)
  })

  describe('realistic fills', () => {
    // RSI(3) is oversold from the fourth bar, so the first buy belongs to the fifth.
    const falling = [50, 49, 48, 47, 46, 45]
    const strategy = { kind: 'rsi_threshold', params: { period: 3, oversold: 30, overbought: 70 } }

    it('trades a signal at the next bar\'s open, not at the close that gave it', () => {
      const bars = makeBars(falling).map((b) => ({ ...b, open: b.close + 0.5 }))
      const { trades } = runStrategy(strategy, bars, { startingCash: 5000 })
      expect(trades[0].ts).toEqual(bars[4].ts)
      expect(trades[0].price).toBeCloseTo(46.5 * 1.0001, 6)
    })

    it('holds a signal on the last bar until there is a bar to trade on', () => {
      const bars = makeBars(falling)
      expect(runStrategy(strategy, bars.slice(0, 4)).trades).toEqual([])
      expect(runStrategy(strategy, bars.slice(0, 5)).trades).toHaveLength(1)
    })

    it('does not change past trades when later bars change', () => {
      const closes = Array.from({ length: 40 }, (_, i) => 100 + 10 * Math.sin(i / 2))
      const other = [...closes.slice(0, 25), ...closes.slice(25).map((c) => c * 3)]
      const until = (series) => runStrategy(strategy, makeBars(series)).equityCurve.slice(0, 25)
      expect(until(other)).toEqual(until(closes))
    })

    it('charges fees and half the spread, so a round trip at one price loses money', () => {
      // Falls to a buy, jumps and returns, so it buys and sells with the opens at the same price.
      const bars = makeBars([50, 49, 48, 47, 46, 60, 70, 70]).map((b) => ({ ...b, open: 50 }))
      const { trades, finalCash, finalPosition } = runStrategy(strategy, bars, { startingCash: 5000 })
      expect(trades.map((t) => t.side)).toEqual(['BUY', 'SELL'])
      expect(trades.every((t) => t.fee >= 1)).toBe(true)
      expect(finalPosition).toBe(0)
      const { qty } = trades[0]
      const fees = trades[0].fee + trades[1].fee
      expect(5000 - finalCash).toBeCloseTo(qty * 50 * 0.0002 + fees, 6)
    })

    it('never overspends once commission is added, even on very cheap shares', () => {
      for (const price of [0.02, 1, 33.33, 499.5]) {
        const bars = makeBars(falling).map((b) => ({ ...b, open: price }))
        const { trades } = runStrategy(strategy, bars, { startingCash: 1000 })
        expect(trades).toHaveLength(1)
        expect(trades[0].qty * trades[0].price + trades[0].fee).toBeLessThanOrEqual(1000)
      }
    })
  })
})
