import { describe, it, expect } from 'vitest'
import { blackScholes, forwardPrice, realisedVolatility } from '../src/instruments/pricing.js'
import { marginCents } from '../src/instruments/margin.js'
import { occSymbol, untradableReason } from '../src/instruments/instrument.js'
import { computeFees, fillFees } from '../src/posttrade/fees.js'
import { isEarlyClose, lastClosedSession, nextSessionClose, sessionClose, tradeDateOf } from '../src/posttrade/calendar.js'

describe('option pricing', () => {
  // Hull, "Options, Futures, and Other Derivatives", example 15.6.
  const hull = { strike: 40, spot: 42, years: 0.5, volatility: 0.2, rate: 0.1 }

  it('matches the textbook call and put', () => {
    expect(blackScholes({ ...hull, optionRight: 'CALL' }).price).toBeCloseTo(4.76, 2)
    expect(blackScholes({ ...hull, optionRight: 'PUT' }).price).toBeCloseTo(0.81, 2)
  })

  it('has greeks that agree with moving each input a little', () => {
    for (const optionRight of ['CALL', 'PUT']) {
      const at = (change) => blackScholes({ ...hull, optionRight, ...change }).price
      const g = blackScholes({ ...hull, optionRight })
      const h = 0.01
      expect(g.delta).toBeCloseTo((at({ spot: 42 + h }) - at({ spot: 42 - h })) / (2 * h), 3)
      expect(g.gamma).toBeCloseTo((at({ spot: 42.5 }) - 2 * at({}) + at({ spot: 41.5 })) / 0.25, 3)
      expect(g.vega).toBeCloseTo((at({ volatility: 0.205 }) - at({ volatility: 0.195 })), 3)
      expect(g.theta).toBeCloseTo(at({ years: 0.5 - 1 / 365 }) - at({}), 3)
      expect(g.rho).toBeCloseTo(at({ rate: 0.105 }) - at({ rate: 0.095 }), 3)
    }
  })

  it('is worth its intrinsic value at expiry', () => {
    expect(blackScholes({ ...hull, optionRight: 'CALL', years: 0 })).toMatchObject({ price: 2, delta: 1 })
    expect(blackScholes({ ...hull, optionRight: 'PUT', years: 0 })).toMatchObject({ price: 0, delta: 0 })
  })

  it('carries a forward at the risk-free rate and refuses to guess volatility from little data', () => {
    expect(forwardPrice({ spot: 100, years: 1, rate: 0.05 })).toBeCloseTo(105.127, 3)
    expect(realisedVolatility([1, 2, 3])).toBeNull()
    const closes = Array.from({ length: 61 }, (_, i) => (i % 2 ? 101 : 100))
    expect(realisedVolatility(closes)).toBeCloseTo(0.159, 2)
  })
})

describe('margin', () => {
  const option = { assetClass: 'OPTION', multiplier: 100, optionRight: 'CALL', strike: 110 }
  it('holds a share of notional for a future, either way round', () => {
    const future = { assetClass: 'FUTURE', multiplier: 50, marginRate: 0.1 }
    expect(marginCents(future, 2, { price: 5000 })).toBe(5_000_000)
    expect(marginCents(future, -2, { price: 5000 })).toBe(5_000_000)
  })
  it('holds the exchange minimum for a written option and nothing for a bought one', () => {
    // 1.50 + max(20 - 10, 10) = 11.50 a share.
    expect(marginCents(option, -1, { price: 1.5, underlyingPrice: 100 })).toBe(115_000)
    expect(marginCents(option, 1, { price: 1.5, underlyingPrice: 100 })).toBe(0)
  })
})

describe('instruments', () => {
  it('builds the OCC symbol', () => {
    expect(occSymbol({ underlying: 'AAPL', expiresOn: '2027-01-15', optionRight: 'PUT', strike: 152.5 })).toBe('AAPL270115P00152500')
  })
  it('says why something cannot be traded', () => {
    const share = { symbol: 'X', assetClass: 'EQUITY', currency: 'USD', status: 'ACTIVE', expiresOn: null }
    expect(untradableReason(share, '2026-01-05')).toBeNull()
    expect(untradableReason({ ...share, assetClass: 'INDEX' }, '2026-01-05')).toMatch(/index/)
    expect(untradableReason({ ...share, currency: 'EUR' }, '2026-01-05')).toMatch(/USD only/)
    expect(untradableReason({ ...share, expiresOn: '2026-01-02' }, '2026-01-05')).toMatch(/expired/)
  })
})

describe('fees', () => {
  it('charges contracts each, over-the-counter on notional, and regulatory fees on securities sold only', () => {
    expect(computeFees({ side: 'BUY', qty: 10, grossCents: 100_000, assetClass: 'OPTION' })).toMatchObject({ totalCents: 650 })
    expect(computeFees({ side: 'SELL', qty: 10, grossCents: 1_000_000, assetClass: 'OPTION' })).toMatchObject({ commissionCents: 650, secFeeCents: 28, tafFeeCents: 3 })
    expect(computeFees({ side: 'SELL', qty: 2, grossCents: 50_000_000, assetClass: 'FUTURE' })).toMatchObject({ totalCents: 450 })
    expect(computeFees({ side: 'SELL', qty: 1, grossCents: 1_000_000, assetClass: 'CFD' })).toMatchObject({ totalCents: 500 })
  })

  it('charges an order the same however many fills it takes', () => {
    const sides = ['BUY', 'SELL']
    for (const side of sides) {
      const prior = { qty: 0, grossCents: 0 }
      let paid = 0
      for (const qty of [10, 50, 1, 939, 100_000]) {
        const fill = { side, qty, grossCents: qty * 1234 }
        paid += fillFees(fill, prior).totalCents
        prior.qty += qty
        prior.grossCents += fill.grossCents
      }
      expect(paid).toBe(computeFees({ side, ...prior }).totalCents)
    }
  })
})

describe('session times', () => {
  const at = (s) => new Date(s)
  it('closes at 16:00 New York time in winter and summer, and early when the exchange does', () => {
    expect(sessionClose('2026-01-05')).toEqual(at('2026-01-05T21:00:00Z'))
    expect(sessionClose('2026-07-06')).toEqual(at('2026-07-06T20:00:00Z'))
    expect(sessionClose('2026-07-06', 'FUTURE')).toEqual(at('2026-07-06T21:00:00Z'))
    expect(sessionClose('2026-12-24')).toEqual(at('2026-12-24T18:00:00Z'))
    expect(isEarlyClose('2026-11-27')).toBe(true)
    expect(isEarlyClose('2026-07-03')).toBe(false) // the holiday itself, observed
  })

  it('expires a DAY order at the first close after it was placed', () => {
    expect(nextSessionClose(at('2026-01-05T15:00:00Z'))).toEqual(at('2026-01-05T21:00:00Z'))
    expect(nextSessionClose(at('2026-01-05T21:00:00Z'))).toEqual(at('2026-01-06T21:00:00Z'))
    expect(nextSessionClose(at('2026-01-02T22:00:00Z'))).toEqual(at('2026-01-05T21:00:00Z')) // Friday evening
    expect(nextSessionClose(at('2026-12-24T19:00:00Z'))).toEqual(at('2026-12-28T21:00:00Z'))
  })

  it('dates a late-evening trade by New York, and a weekend one to Monday', () => {
    expect(tradeDateOf(at('2026-01-06T02:00:00Z'))).toBe('2026-01-05')
    expect(tradeDateOf(at('2026-01-03T15:00:00Z'))).toBe('2026-01-05')
  })

  it('knows the last session that has finished', () => {
    expect(lastClosedSession(at('2026-01-05T21:30:00Z'))).toBe('2026-01-02')
    expect(lastClosedSession(at('2026-01-05T22:30:00Z'))).toBe('2026-01-05')
    expect(lastClosedSession(at('2026-01-05T22:30:00Z'), 3_600_000)).toBe('2026-01-02')
    expect(lastClosedSession(at('2026-01-04T12:00:00Z'))).toBe('2026-01-02')
  })
})
