import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, initSchema } from '../src/db/duckdb.js'
import { storeBars } from '../src/data/marketData.js'
import { createQuotes, marketOf } from '../src/instruments/quotes.js'

const row = (symbol, overrides = {}) => ({ symbol, asset_class: 'EQUITY', multiplier: '1', price_symbol: symbol, underlying: null, ...overrides })

describe('quote statistics', () => {
  let db
  beforeEach(async () => {
    db = openDatabase(':memory:')
    await initSchema(db)
  })
  afterEach(() => db.close())

  const quotesFor = (...rows) => createQuotes({ db, pg: { query: async (_, [symbols]) => rows.filter((r) => symbols.includes(r.symbol)) } })
  const bars = (symbol, count, volume) => storeBars(db, Array.from({ length: count }, (_, i) => {
    const close = i % 2 ? 101 : 100
    return { symbol, ts: new Date(Date.UTC(2026, 0, 1 + i)), open: close, high: close, low: close, close, volume: volume(i) }
  }))

  it('gives daily volatility and a month of average volume, only for the symbol asked about', async () => {
    await bars('AAPL', 40, (i) => (i < 20 ? 9_000_000 : 1_000_000))
    const quotes = quotesFor(row('AAPL'))
    const quote = (await quotes.get(['AAPL'], { statsFor: 'AAPL' })).get('AAPL')
    expect(quote.stats.adv).toBe(1_000_000)
    expect(quote.stats.volatility).toBeCloseTo(0.01, 3) // moves about 1% a day
    expect(marketOf(quote)).toMatchObject({ symbol: 'AAPL', assetClass: 'EQUITY', price: 101, adv: 1_000_000 })
    expect((await quotes.get(['AAPL'])).get('AAPL').stats).toBeUndefined()
  })

  it('estimates VWAP from the bar, where volume is published', async () => {
    const bar = (symbol, volume) => ({ symbol, ts: new Date(Date.UTC(2026, 0, 5)), open: 100, high: 104, low: 98, close: 101, volume })
    await storeBars(db, [bar('AAPL', 5000), bar('IDLE', 0), bar('^GSPC', 5000)])
    const quotes = quotesFor(row('AAPL'), row('IDLE'), row('^GSPC', { asset_class: 'INDEX' }), row('AAPL-CFD', { asset_class: 'CFD', underlying: 'AAPL', price_symbol: null }))
    const vwaps = [...(await quotes.get(['AAPL', 'IDLE', '^GSPC', 'AAPL-CFD'])).values()].map((q) => q.vwap)
    expect(vwaps).toEqual([101, null, null, null]) // (104 + 98 + 101) / 3
  })

  it('takes a contract\'s from its underlying, and says so when there is too little history', async () => {
    await bars('AAPL', 5, () => 3_000_000)
    const quotes = quotesFor(row('AAPL'), row('AAPL-CFD', { asset_class: 'CFD', underlying: 'AAPL', price_symbol: null }))
    expect((await quotes.get(['AAPL-CFD'], { statsFor: 'AAPL-CFD' })).get('AAPL-CFD').stats).toEqual({ volatility: null, adv: 3_000_000 })
  })
})
