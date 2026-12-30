import { describe, it, expect } from 'vitest'
import { fillPrice, impactBps, quoteAt, spreadBps, worstPrice } from '../../src/execution/quoteModel.js'

const BAR = new Date('2026-01-05T00:00:00Z')
const AT = new Date('2026-01-05T15:00:00Z')
const market = (overrides = {}) => ({ symbol: 'AAPL', price: 150, barTs: BAR, assetClass: 'EQUITY', volatility: 0.02, adv: 5_000_000, ...overrides })
const seconds = Array.from({ length: 500 }, (_, i) => new Date(AT.getTime() + i * 1000))

describe('synthetic quotes', () => {
  it('gives the same quote for the same symbol, bar and time, marked as synthetic', () => {
    expect(quoteAt(market(), AT)).toEqual(quoteAt(market(), new Date(AT)))
    expect(quoteAt(market(), AT)).toMatchObject({ symbol: 'AAPL', ts: AT, source: 'synthetic' })
  })

  it('changes with the time, the bar and the symbol', () => {
    const wide = market({ price: 5000 })
    const mids = (m) => seconds.slice(0, 20).map((s) => quoteAt(m, s).mid)
    expect(new Set(mids(wide)).size).toBeGreaterThan(5)
    expect(mids(wide)).not.toEqual(mids({ ...wide, barTs: new Date('2026-01-06T00:00:00Z') }))
    expect(mids(wide)).not.toEqual(mids({ ...wide, symbol: 'IBM' }))
  })

  it('keeps the bid below the ask and the bar price between them', () => {
    for (const m of [market(), market({ price: 0.02 }), market({ price: 1.0834, assetClass: 'FX' }), market({ price: 0.01, assetClass: 'OPTION' })]) {
      for (const at of seconds) {
        const { bid, ask, mid } = quoteAt(m, at)
        expect(bid).toBeGreaterThan(0)
        expect(bid).toBeLessThan(ask)
        expect(bid).toBeLessThanOrEqual(m.price)
        expect(ask).toBeGreaterThanOrEqual(m.price)
        expect(mid).toBeCloseTo((bid + ask) / 2, 10)
      }
    }
  })

  it('quotes a wider spread for volatile and for thinly traded symbols', () => {
    expect(spreadBps(market())).toBeCloseTo(2)
    expect(spreadBps(market({ volatility: 0.06 }))).toBeGreaterThan(spreadBps(market()))
    expect(spreadBps(market({ adv: 50_000 }))).toBeGreaterThan(spreadBps(market()))
    expect(spreadBps({})).toBeCloseTo(2) // nothing known about the instrument
  })

  it('deals in funds at their net asset value', () => {
    const fund = market({ assetClass: 'FUND', price: 42.5 })
    const quote = quoteAt(fund, AT)
    expect(quote).toMatchObject({ bid: 42.5, ask: 42.5 })
    expect(fillPrice(fund, quote, { side: 'BUY', quantity: 1_000_000 })).toBe(42.5)
  })
})

describe('fill prices', () => {
  const quote = quoteAt(market(), AT)

  it('starts a buy at the ask and a sell at the bid', () => {
    expect(fillPrice(market(), quote, { side: 'BUY', quantity: 1 })).toBe(quote.ask)
    expect(fillPrice(market(), quote, { side: 'SELL', quantity: 1 })).toBe(quote.bid)
  })

  it('costs more for a larger order, and for the later slices of one', () => {
    const buy = (quantity, filledBefore) => fillPrice(market(), quote, { side: 'BUY', quantity, filledBefore })
    const sell = (quantity) => fillPrice(market(), quote, { side: 'SELL', quantity })
    expect(buy(100_000)).toBeGreaterThan(buy(1000))
    expect(sell(100_000)).toBeLessThan(sell(1000))
    expect(buy(1000, 400_000)).toBeGreaterThan(buy(1000))
    expect(impactBps(market(), { quantity: 100_000 })).toBeGreaterThan(impactBps(market(), { quantity: 10_000 }))
  })

  it('never pays more than the worst price that cash was reserved for', () => {
    for (const m of [market(), market({ price: 0.5 }), market({ price: 3, assetClass: 'OPTION' }), market({ adv: 20_000, volatility: 0.05 })]) {
      for (const quantity of [1, 500, 20_000]) {
        for (const at of seconds.slice(0, 100)) {
          const q = quoteAt(m, at)
          expect(fillPrice(m, q, { side: 'BUY', quantity, algo: 'VWAP' })).toBeLessThanOrEqual(worstPrice(m, { side: 'BUY', quantity }))
          expect(fillPrice(m, q, { side: 'SELL', quantity, algo: 'VWAP' })).toBeGreaterThanOrEqual(worstPrice(m, { side: 'SELL', quantity }))
        }
      }
    }
  })
})
