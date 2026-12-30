import { lastBar, loadBars } from '../data/marketData.js'
import { sessionClose } from '../posttrade/calendar.js'
import { INSTRUMENT_COLUMNS, isDerivative, toInstrument } from './instrument.js'
import { blackScholes, forwardPrice, realisedVolatility, yearsUntil } from './pricing.js'

/** Classes with no traded volume to limit a fill by. */
const NO_VOLUME = ['INDEX', 'FX', 'FUND']
const VOLATILITY_BARS = 61
/** Daily bars that average volume is taken over: about a month of trading. */
const VOLUME_BARS = 20
const TRADING_DAYS = 252

/**
 * A bar's volume-weighted average price, estimated as is usual without the trades themselves: the
 * mean of its high, low and close. Null without volume, when there is nothing to weight by.
 */
const barVwap = ({ high, low, close }, volume) => (volume > 0 ? (high + low + close) / 3 : null)

/** A quote as the simulated venue needs it to work out a bid, an ask and an order's impact. */
export const marketOf = ({ instrument, price, barTs, asOf, stats }) => ({
  symbol: instrument.symbol, assetClass: instrument.assetClass, price, barTs: barTs ?? asOf ?? null, ...stats,
})

export async function findInstruments(db, symbols) {
  const rows = await db.query(`SELECT ${INSTRUMENT_COLUMNS} FROM instruments WHERE symbol = ANY($1)`, [symbols])
  return new Map(rows.map((r) => [r.symbol, toInstrument(r)]))
}

/**
 * Prices every kind of instrument in one place: from its own bars when it has them, otherwise
 * from its underlying's.
 *
 * A quote is `{ instrument, price, asOf, volume, barTs, vwap, underlyingPrice, volatility?, greeks? }`.
 * `price` is null when there is nothing to price from, and `volume` when none is published.
 * `asOf` is the time of the bar the price comes from, the underlying's for a derived price;
 * `barTs` is the instrument's own bar, whose volume limits its fills, and `vwap` that bar's
 * estimated average price, null without volume. `stats`, when asked for, is
 * `{ volatility, adv }`: the daily volatility and average daily volume of what it is priced from.
 *
 * @param {{ db: object|null, pg: object, now?: () => Date }} deps DuckDB for bars, Postgres for terms
 */
export function createQuotes({ db, pg, now = () => new Date() }) {
  async function price(instrument, instruments) {
    const { assetClass, priceSymbol, underlying } = instrument
    const base = { instrument, price: null, asOf: null, volume: null, barTs: null, vwap: null, underlyingPrice: null }

    if (!['OPTION', 'FORWARD', 'CFD'].includes(assetClass)) {
      const bar = await lastBar(db, priceSymbol)
      if (!bar) return base
      const volume = NO_VOLUME.includes(assetClass) ? null : bar.volume
      return { ...base, price: bar.close, asOf: bar.ts, barTs: bar.ts, volume, vwap: barVwap(bar, volume) }
    }

    const parent = await price(instruments.get(underlying), instruments)
    const spot = parent.price
    if (spot == null) return base
    const quote = { ...base, asOf: parent.asOf, underlyingPrice: spot }
    if (assetClass === 'CFD') return { ...quote, price: spot }

    const years = yearsUntil(sessionClose(instrument.expiresOn, assetClass), now())
    if (assetClass === 'FORWARD') return { ...quote, price: round(forwardPrice({ spot, years })) }

    const volatility =
      instrument.impliedVol ??
      realisedVolatility(
        (await loadBars(db, instruments.get(underlying).priceSymbol, { limit: VOLATILITY_BARS })).map((b) => b.close),
      )
    if (volatility == null) return quote
    const { price: value, ...greeks } = blackScholes({ ...instrument, spot, years, volatility })
    return { ...quote, price: Math.max(0.01, round(value)), volatility, greeks }
  }

  async function stats(instrument, instruments) {
    let source = instrument
    while (isDerivative(source) && source.underlying) source = instruments.get(source.underlying)
    const bars = db ? await loadBars(db, source.priceSymbol, { limit: VOLATILITY_BARS }) : []
    const annual = instrument.impliedVol ?? realisedVolatility(bars.map((b) => b.close))
    const volumes = bars.slice(-VOLUME_BARS).map((b) => b.volume).filter((v) => v > 0)
    return {
      volatility: annual == null ? null : annual / Math.sqrt(TRADING_DAYS),
      adv: volumes.length === 0 ? null : volumes.reduce((a, b) => a + b, 0) / volumes.length,
    }
  }

  return {
    /**
     * Quotes for the symbols that are known instruments, keyed by symbol.
     * @param {string[]} symbols
     * @param {{ statsFor?: string }} [options] the symbol about to trade, whose quote also gets `stats`
     */
    async get(symbols, { statsFor = null } = {}) {
      const wanted = [...new Set(symbols)]
      if (!pg || wanted.length === 0) return new Map()
      const instruments = await findInstruments(pg, wanted)
      // An option on a future needs two steps to reach a price.
      for (let depth = 0; depth < 3; depth++) {
        const missing = [...instruments.values()].map((i) => i.underlying).filter((s) => s && !instruments.has(s))
        if (missing.length === 0) break
        for (const [symbol, instrument] of await findInstruments(pg, missing)) instruments.set(symbol, instrument)
      }
      const known = wanted.filter((s) => instruments.has(s))
      const found = new Map(await Promise.all(known.map(async (s) => [s, await price(instruments.get(s), instruments)])))
      if (found.has(statsFor)) found.get(statsFor).stats = await stats(instruments.get(statsFor), instruments)
      return found
    },
  }
}

const round = (value) => Math.round(value * 10_000) / 10_000
