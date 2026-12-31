import { describe, it, expect } from 'vitest'
import { evaluatePreTrade } from '../../src/orders/preTradeRisk.js'

const share = { symbol: 'AAPL', assetClass: 'EQUITY', currency: 'USD', multiplier: 1, status: 'ACTIVE', expiresOn: null, marginRate: null }
const call = { ...share, symbol: 'AAPL260116C00150000', assetClass: 'OPTION', multiplier: 100, underlying: 'AAPL', optionRight: 'CALL', strike: 150, expiresOn: '2026-01-16' }
const future = { ...share, symbol: 'ESH26', assetClass: 'FUTURE', multiplier: 50, expiresOn: '2026-03-20', marginRate: 0.1 }
const flat = { quantity: 0, marginCents: 0, pendingBuy: 0, pendingSell: 0 }
const base = {
  symbol: 'AAPL', instrument: share, side: 'BUY', quantity: 100, limitPrice: 150, marketPrice: 150, underlyingPrice: null,
  availableCents: 100_000_000, equityCents: 100_000_000, position: flat, today: '2026-01-05',
}
const judge = (changes) => evaluatePreTrade({ ...base, ...changes })
const reasons = (changes) => judge(changes).reasons.join(' ')

describe('evaluatePreTrade', () => {
  it('accepts a buy the account can fund, and says how much cash it ties up', () => {
    expect(judge()).toMatchObject({ decision: 'ACCEPT', notionalCents: 1_500_000, reservedCents: 1_500_100 })
  })

  it('rejects a buy that needs more cash than is available, commission included', () => {
    expect(reasons({ availableCents: 1_500_000 })).toMatch(/Insufficient buying power: needs \$15,?001\.00/)
  })

  it('rejects selling more shares than are held, counting sales already working', () => {
    expect(reasons({ side: 'SELL', position: { ...flat, quantity: 40 } })).toMatch(/Short selling is not allowed: selling 100 AAPL, holding 40/)
    expect(reasons({ side: 'SELL', position: { ...flat, quantity: 150, pendingSell: 100 } })).toMatch(/holding 50/)
  })

  it('refuses an unknown symbol, an index, a foreign currency and a missing price', () => {
    expect(reasons({ instrument: null })).toMatch(/Unknown symbol AAPL/)
    expect(reasons({ instrument: { ...share, assetClass: 'INDEX' } })).toMatch(/is an index/)
    expect(reasons({ instrument: { ...share, currency: 'JPY' } })).toMatch(/trades in JPY/)
    expect(judge({ marketPrice: null })).toMatchObject({ decision: 'REJECT', notionalCents: null })
  })

  it('refuses everything while trading is stopped, even a sale that reduces a position', () => {
    expect(reasons({ haltReason: 'bad prices' })).toBe('Trading is stopped: bad prices')
    expect(judge({ haltReason: 'x', side: 'SELL', position: { ...flat, quantity: 100 } }).decision).toBe('REJECT')
  })

  it('refuses an old price, naming whose it is', () => {
    expect(reasons({ stalePriceDate: '2025-10-01' })).toMatch(/latest AAPL price is from 2025-10-01, too old/)
    expect(reasons({ symbol: call.symbol, instrument: call, stalePriceDate: '2025-10-01', underlyingPrice: 150 })).toMatch(/latest AAPL price/)
  })

  it('refuses an order over the most one may be worth, judging an amended order whole', () => {
    expect(judge({ maxOrderCents: 1_500_000 }).decision).toBe('ACCEPT')
    expect(reasons({ maxOrderCents: 1_499_999 })).toMatch(/worth \$15000\.00 and the most allowed is \$14999\.99/)
    expect(reasons({ maxOrderCents: 1_500_000, orderQuantity: 101 })).toMatch(/worth \$15150\.00/)
    expect(judge({ maxOrderCents: 0 }).decision).toBe('ACCEPT')
    // A contract counts at what it controls: one future at 5,000 with 50 units each is $250,000.
    expect(reasons({ symbol: 'ESH26', instrument: future, quantity: 1, limitPrice: null, marketPrice: 5000, maxOrderCents: 20_000_000 })).toMatch(/\$250000\.00/)
  })

  it('lets a restricted symbol be sold off but not bought, or bought past flat', () => {
    const restriction = { symbol: 'AAPL', reason: 'too risky' }
    expect(reasons({ restriction })).toMatch(/AAPL is on your restricted list \(too risky\)/)
    expect(judge({ restriction, side: 'SELL', position: { ...flat, quantity: 100 } }).decision).toBe('ACCEPT')
    const written = { restriction, symbol: call.symbol, instrument: call, limitPrice: 5, marketPrice: 5, underlyingPrice: 150, position: { ...flat, quantity: -2, marginCents: 700_000 } }
    expect(judge({ ...written, quantity: 2 }).decision).toBe('ACCEPT')
    expect(reasons({ ...written, quantity: 3 })).toMatch(/restricted list/)
  })

  it('says where the order would leave the position', () => {
    expect(judge({ position: { ...flat, quantity: 50, pendingBuy: 25 } })).toMatchObject({ positionAfter: 175, concentrationAfter: 0.02625 })
  })

  describe('price collar', () => {
    it('refuses a limit more than 10% through the market, on the side that would hurt', () => {
      expect(judge({ limitPrice: 165 }).decision).toBe('ACCEPT')
      expect(reasons({ limitPrice: 1500 })).toMatch(/900% above the market/)
      expect(reasons({ side: 'SELL', limitPrice: 15, position: { ...flat, quantity: 100 } })).toMatch(/90% below the market/)
    })
    it('allows a limit far away on the patient side', () => {
      expect(judge({ limitPrice: 75 }).decision).toBe('ACCEPT')
      expect(judge({ side: 'SELL', limitPrice: 300, position: { ...flat, quantity: 100 } }).decision).toBe('ACCEPT')
    })
  })

  describe('concentration', () => {
    it('rejects a buy that would leave the account over the limit', () => {
      expect(reasons({ quantity: 600, availableCents: 10_000_000, equityCents: 10_000_000 })).toMatch(/exceeds concentration limit/)
    })
    it('measures against everything the account holds, not just cash', () => {
      // $90,000 more of AAPL with $100,000 cash is 90% of cash but 9% of a $1,000,000 account.
      expect(judge({ quantity: 600, availableCents: 10_000_000 }).decision).toBe('ACCEPT')
    })
    it('counts buys still working', () => {
      expect(reasons({ position: { ...flat, pendingBuy: 5000 } })).toMatch(/exceeds concentration limit/)
    })
    it('never blocks an order that makes the position smaller', () => {
      const result = judge({ side: 'SELL', position: { ...flat, quantity: 6000 }, availableCents: 0 })
      expect(result.decision).toBe('ACCEPT')
      expect(result.alerts.some((a) => a.severity === 'high')).toBe(true)
    })
  })

  describe('contracts', () => {
    const option = { symbol: call.symbol, instrument: call, quantity: 2, limitPrice: 5, marketPrice: 5, underlyingPrice: 150 }

    it('charges an option its premium times 100', () => {
      expect(judge(option).notionalCents).toBe(100_000)
    })
    it('lets an option be written against margin, less the premium received', () => {
      const result = judge({ ...option, side: 'SELL' })
      expect(result.decision).toBe('ACCEPT')
      // Margin is (5 + 20% of 150) x 100 x 2 = $7,000, of which $1,000 comes in as premium.
      expect(result.reservedCents).toBeGreaterThanOrEqual(600_000)
      expect(result.reservedCents).toBeLessThan(601_000)
      expect(reasons({ ...option, side: 'SELL', availableCents: 500_000 })).toMatch(/margin/)
    })
    it('takes only margin for a future, long or short', () => {
      const order = { symbol: 'ESH26', instrument: future, quantity: 1, limitPrice: null, marketPrice: 5000 }
      for (const side of ['BUY', 'SELL']) {
        const { decision, reservedCents } = judge({ ...order, side })
        expect(decision).toBe('ACCEPT')
        expect(reservedCents).toBeGreaterThanOrEqual(2_500_000)
        expect(reservedCents).toBeLessThan(2_501_000)
      }
    })
    it('lets a future be closed with no cash to spare, and refuses one that has expired', () => {
      const position = { ...flat, quantity: 1, marginCents: 2_500_000 }
      const close = { symbol: 'ESH26', instrument: future, side: 'SELL', quantity: 1, limitPrice: null, marketPrice: 5000, position }
      expect(judge({ ...close, availableCents: 0 }).decision).toBe('ACCEPT')
      expect(reasons({ ...close, today: '2026-03-21' })).toMatch(/expired on 2026-03-20/)
    })
  })
})
