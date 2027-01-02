import { describe, expect, it } from 'vitest'
import { availableVolume, isMarketable, mayTrade, remainderCancelled, tradableQuantity } from '../../src/pipeline/executionRules.js'

const NOW = new Date('2026-01-06T15:00:00Z')
const order = (overrides) => ({ side: 'BUY', quantity: 100, filledQuantity: 0, limitPrice: null, timeInForce: 'DAY', expiresAt: '2026-01-06T21:00:00Z', ...overrides })
const quote = (overrides) => ({ instrument: { assetClass: 'EQUITY', expiresOn: null }, price: 150, asOf: new Date('2026-01-05'), ...overrides })
const judge = (o, q = quote(), market = {}) => mayTrade(order(o), q, { now: NOW, isOpen: () => true, ...market })

describe('whether an order may trade now', () => {
  it('may, in an open market at a recent price within its limit', () => {
    expect(judge()).toEqual({ action: 'TRADE' })
    expect(judge({ limitPrice: 150 })).toEqual({ action: 'TRADE' })
  })

  it('expires when its time or its contract is up, whatever the market does', () => {
    expect(judge({ expiresAt: NOW.toISOString() }, undefined)).toMatchObject({ action: 'EXPIRE', reason: expect.stringMatching(/DAY order/) })
    const expired = quote({ price: null, instrument: { assetClass: 'OPTION', expiresOn: '2026-01-05' } })
    expect(judge({ timeInForce: 'GTC', expiresAt: null }, expired)).toMatchObject({ action: 'EXPIRE', reason: 'The contract has expired' })
    expect(judge({}, quote({ instrument: { assetClass: 'OPTION', expiresOn: '2026-01-06' } })).action).toBe('TRADE') // its last day
  })

  it('waits for a price, even an order that may not rest', () => {
    for (const q of [quote({ price: null }), null]) expect(judge({ timeInForce: 'IOC' }, q).action).toBe('REST')
  })

  const blocked = [
    ['the market is closed', {}, quote(), { isOpen: () => false }],
    ['the price is old', {}, quote({ asOf: new Date('2025-12-29') }), {}],
    ['the limit is out of reach', { limitPrice: 149.99 }, quote(), {}],
  ]
  it.each(blocked)('rests, or is cancelled if it may not, when %s', (_why, o, q, market) => {
    for (const timeInForce of ['DAY', 'GTC']) expect(judge({ ...o, timeInForce }, q, market).action).toBe('REST')
    for (const timeInForce of ['IOC', 'FOK']) expect(judge({ ...o, timeInForce }, q, market).action).toBe('CANCEL')
  })

  it('asks about the market the instrument trades in', () => {
    const isOpen = (_now, assetClass) => assetClass === 'CRYPTO'
    expect(judge({}, quote({ instrument: { assetClass: 'CRYPTO' } }), { isOpen }).action).toBe('TRADE')
    expect(judge({}, quote(), { isOpen }).action).toBe('REST')
  })
})

describe('limit prices', () => {
  it('never let a buy pay more or a sale take less', () => {
    expect(isMarketable({ side: 'BUY', limitPrice: 100 }, 100.01)).toBe(false)
    expect(isMarketable({ side: 'SELL', limitPrice: 100 }, 99.99)).toBe(false)
    expect(isMarketable({ side: 'SELL', limitPrice: 100 }, 100)).toBe(true)
    expect(isMarketable({ side: 'SELL', limitPrice: null }, 1)).toBe(true)
  })
})

describe('how much trades', () => {
  it('is at most a share of the bar, less what other fills took of it', () => {
    expect(availableVolume({ volume: 10_005, participation: 0.1, used: 0 })).toBe(1000)
    expect(availableVolume({ volume: 10_000, participation: 0.1, used: 400 })).toBe(600)
    expect(availableVolume({ volume: 10_000, participation: 0.1, used: 2000 })).toBe(0)
    expect(availableVolume({ volume: null, participation: 0.1, used: 5 })).toBe(Infinity)
  })

  it('is the unfilled part, or what there is', () => {
    expect(tradableQuantity(order(), Infinity)).toEqual({ action: 'TRADE', quantity: 100 })
    expect(tradableQuantity(order({ filledQuantity: 70 }), 50)).toEqual({ action: 'TRADE', quantity: 30 })
    expect(tradableQuantity(order(), 40)).toEqual({ action: 'TRADE', quantity: 40 })
    expect(tradableQuantity(order(), 0).action).toBe('REST')
    expect(tradableQuantity(order({ timeInForce: 'IOC' }), 0).action).toBe('CANCEL')
  })

  it('is everything or nothing for a FOK order', () => {
    expect(tradableQuantity(order({ timeInForce: 'FOK' }), 99)).toMatchObject({ action: 'CANCEL', reason: 'Only 99 available in the market' })
    expect(tradableQuantity(order({ timeInForce: 'FOK' }), 100)).toEqual({ action: 'TRADE', quantity: 100 })
  })

  it('cancels the remainder only of an order that may not rest', () => {
    expect(remainderCancelled(order({ timeInForce: 'IOC' }), 40, 40)).toMatch(/only 40 available/)
    expect(remainderCancelled(order({ timeInForce: 'IOC' }), 100, 400)).toBeNull()
    expect(remainderCancelled(order(), 40, 40)).toBeNull()
  })
})
