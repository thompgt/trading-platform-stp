import { describe, it, expect } from 'vitest'
import { evaluatePreTrade } from '../../src/orders/preTradeRisk.js'

const base = { symbol: 'AAPL', side: 'BUY', quantity: 100, price: 150, cashCents: 100_000_000, positionQty: 0 }

describe('evaluatePreTrade', () => {
  it('accepts a buy the account can fund and stay diversified on', () => {
    const result = evaluatePreTrade(base)
    expect(result.decision).toBe('ACCEPT')
    expect(result.notionalCents).toBe(1_500_000)
  })

  it('rejects a buy that needs more cash than is available, commission included', () => {
    // $15,000 notional + $7.50 commission against exactly $15,000.
    const result = evaluatePreTrade({ ...base, cashCents: 1_500_000 })
    expect(result.decision).toBe('REJECT')
    expect(result.reasons[0]).toMatch(/Insufficient buying power: needs \$15007\.50/)
  })

  it('rejects selling more shares than are held', () => {
    const result = evaluatePreTrade({ ...base, side: 'SELL', positionQty: 40 })
    expect(result.decision).toBe('REJECT')
    expect(result.reasons[0]).toMatch(/Short selling is not allowed: selling 100 AAPL, holding 40/)
  })

  it('rejects a buy that would leave the account over the concentration limit', () => {
    // $90,000 of AAPL out of $100,000 equity is 90%, over the 70% hard limit.
    const result = evaluatePreTrade({ ...base, quantity: 600, cashCents: 10_000_000 })
    expect(result.decision).toBe('REJECT')
    expect(result.reasons.join(' ')).toMatch(/exceeds concentration limit/)
  })

  it('rejects an order with no price to judge it at, instead of inventing one', () => {
    const result = evaluatePreTrade({ ...base, price: null })
    expect(result.decision).toBe('REJECT')
    expect(result.reasons[0]).toMatch(/No reference price for AAPL/)
    expect(result.notionalCents).toBeNull()
  })
})
