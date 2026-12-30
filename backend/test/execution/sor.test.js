import { describe, it, expect } from 'vitest'
import { estimateTransactionCost } from '../../src/execution/tca.js'
import { VENUES, generateExecutionSchedule, allocateShares, routeChildOrder } from '../../src/execution/sor.js'
import { seededRandom } from '../../src/lib/seededRandom.js'
import { simulateVenueExecution } from '../../src/execution/venueSim.js'
import { InMemoryEventBus } from '../../src/events/eventBus.js'
import { TOPICS } from '../../src/events/topics.js'

describe('Smart Order Router & TCA', () => {
  it('computes realistic transaction costs and market impact', () => {
    const tca = estimateTransactionCost({
      quantity: 5000,
      price: 150.0,
      adv: 1_000_000,
      volatility: 0.02,
      spreadBps: 2.0,
      algo: 'VWAP',
    })

    expect(tca.notional).toBe(750000)
    expect(tca.spreadCostBps).toBe(1.0)
    expect(tca.permanentImpactBps).toBeGreaterThan(0)
    expect(tca.temporaryImpactBps).toBeGreaterThan(0)
    expect(tca.totalSlippageBps).toBeGreaterThan(1.0)
    expect(tca.totalCostDollars).toBeGreaterThan(0)
  })

  it('generates TWAP execution schedules with exact sum of shares', () => {
    const order = { symbol: 'AAPL', side: 'BUY', quantity: 1000 }
    const slices = generateExecutionSchedule(order, { algo: 'TWAP', slices: 4 })

    expect(slices.length).toBe(4)
    const totalShares = slices.reduce((sum, s) => sum + s.quantity, 0)
    expect(totalShares).toBe(1000)
    expect(slices[0].quantity).toBe(250)
  })

  it('generates VWAP execution schedules matching intraday curve', () => {
    const order = { symbol: 'NVDA', side: 'SELL', quantity: 2000 }
    const slices = generateExecutionSchedule(order, { algo: 'VWAP', slices: 5 })

    expect(slices.length).toBe(5)
    const totalShares = slices.reduce((sum, s) => sum + s.quantity, 0)
    expect(totalShares).toBe(2000)
    // Morning slice should be larger than midday slice in typical U-shape
    expect(slices[0].quantity).toBeGreaterThan(slices[3].quantity)
  })

  it('selects optimal venues and simulates fill execution with event publishing', async () => {
    const bus = new InMemoryEventBus()
    const order = { id: 'ord-sor-1', clientOrderId: 'cl-1', symbol: 'MSFT', side: 'BUY', quantity: 600 }
    const slices = generateExecutionSchedule(order, { algo: 'TWAP', slices: 3 })

    const fills = await simulateVenueExecution(order, slices, { price: 400 }, { eventBus: bus })

    expect(fills.length).toBe(3)
    expect(fills[0].symbol).toBe('MSFT')
    expect(fills[0].venue).toBeDefined()
    expect(fills[0].price).toBeCloseTo(400.0, 0)

    const fillEvents = bus.getHistory(TOPICS.EXECUTIONS_FILLS)
    expect(fillEvents.length).toBe(3)
    expect(fillEvents[0].event.payload.fill.orderId).toBe('ord-sor-1')
  })

  it('never produces an empty or negative slice, however small the order', () => {
    for (const algo of ['TWAP', 'VWAP']) {
      for (const quantity of [1, 2, 3, 7]) {
        const slices = generateExecutionSchedule({ symbol: 'X', side: 'BUY', quantity }, { algo, slices: 5 })
        expect(slices.every((s) => Number.isInteger(s.quantity) && s.quantity > 0)).toBe(true)
        expect(slices.reduce((a, s) => a + s.quantity, 0)).toBe(quantity)
        expect(slices.map((s) => s.sliceIndex)).toEqual(slices.map((_, i) => i + 1))
      }
    }
  })

  it('allocates shares exactly by largest remainder', () => {
    expect(allocateShares(10, [1, 1, 1])).toEqual([4, 3, 3])
    expect(allocateShares(3, [5, 5, 5, 5, 5])).toEqual([1, 1, 1, 0, 0])
  })

  it('tries the cheapest venue first and falls through to a lit exchange', () => {
    const draws = (...values) => () => values.shift()
    expect(routeChildOrder(draws(0.1)).id).toBe('DARK_POOL_CROSS')
    expect(routeChildOrder(draws(0.9, 0.1)).id).toBe('INTERNAL_CROSS')
    expect(routeChildOrder(draws(0.9, 0.9, 0.1)).id).toBe('LIT_NASDAQ')
    expect(routeChildOrder(() => 0.99).id).toBe('LIT_NYSE')
  })

  it('spreads many fills over the venues in line with their fill probabilities', () => {
    const random = seededRandom('routing')
    const counts = Object.fromEntries(VENUES.map((v) => [v.id, 0]))
    for (let i = 0; i < 10_000; i++) counts[routeChildOrder(random).id]++
    expect(counts.DARK_POOL_CROSS / 10_000).toBeCloseTo(0.45, 1)
    expect(counts.INTERNAL_CROSS / 10_000).toBeCloseTo(0.55 * 0.2, 1)
    expect(counts.LIT_NASDAQ / 10_000).toBeCloseTo(0.55 * 0.8 * 0.95, 1)
    expect(counts.LIT_NYSE).toBeGreaterThan(0)
  })

  it('fills the same order at the same prices when it is replayed at the same time', async () => {
    const now = () => new Date('2026-01-05T15:00:00Z')
    const order = { id: 'ord-repeat', clientOrderId: 'c', accountId: 'A', symbol: 'MSFT', side: 'BUY', quantity: 600 }
    const slices = generateExecutionSchedule(order, { algo: 'TWAP', slices: 3 })
    const a = await simulateVenueExecution(order, slices, { price: 400 }, { now })
    const b = await simulateVenueExecution(order, slices, { price: 400 }, { now })
    const terms = (fills) => fills.map((f) => [f.price, f.bid, f.ask, f.venue])
    expect(terms(a)).toEqual(terms(b))
    expect(a[0].quoteSource).toBe('synthetic')
    expect(new Set([...a, ...b].map((f) => f.venueExecId)).size).toBe(6)
  })

  it('never fills a limit order through its limit', async () => {
    const buy = { id: 'b', symbol: 'X', side: 'BUY', quantity: 100, limitPrice: 100 }
    const fills = await simulateVenueExecution(buy, generateExecutionSchedule(buy, { algo: 'TWAP', slices: 2 }), { price: 100 })
    expect(fills.every((f) => f.price <= 100)).toBe(true)

    const sell = { id: 's', symbol: 'X', side: 'SELL', quantity: 100, limitPrice: 100 }
    const low = await simulateVenueExecution(sell, generateExecutionSchedule(sell, { algo: 'TWAP', slices: 2 }), { price: 100 })
    expect(low.every((f) => f.price >= 100)).toBe(true)
  })

  it('fills buys from the ask and sells from the bid, and charges a larger order more per share', async () => {
    const now = () => new Date('2026-01-05T15:00:00Z')
    const average = async (side, quantity) => {
      const order = { id: 'o', symbol: 'X', side, quantity }
      const fills = await simulateVenueExecution(order, generateExecutionSchedule(order), { price: 100 }, { now })
      expect(fills.every((f) => (side === 'BUY' ? f.price >= f.ask : f.price <= f.bid))).toBe(true)
      return fills.reduce((sum, f) => sum + f.price * f.quantity, 0) / quantity
    }
    expect(await average('BUY', 500_000)).toBeGreaterThan(await average('BUY', 500))
    expect(await average('SELL', 500_000)).toBeLessThan(await average('SELL', 500))
  })
})
