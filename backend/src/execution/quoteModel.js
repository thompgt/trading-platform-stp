import { seededRandom } from '../lib/seededRandom.js'
import { DEFAULT_TCA_PARAMS, estimateTransactionCost } from './tca.js'

/** No free source publishes real quotes, so these are made up from the bars, and say so. */
export const QUOTE_SOURCE = 'synthetic'

/** Typical spread for an ordinary instrument of each class, in basis points of its price. */
const BASE_SPREAD_BPS = { FX: 1, CRYPTO: 5, OPTION: 100 }
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))

/** A fund deals once a day at its net asset value: it has no spread, and an order does not move it. */
const dealsAtNav = ({ assetClass }) => assetClass === 'FUND'

/** The smallest price step. Currencies and prices under a dollar need finer ones than a cent. */
const ticksPerDollar = ({ assetClass, price }) => (assetClass === 'FX' || price < 1 ? 10_000 : 100)

/** Wider for volatile or thinly traded instruments. */
export function spreadBps({ assetClass, volatility, adv }) {
  const { defaultSpreadBps, defaultVolatility, defaultADV } = DEFAULT_TCA_PARAMS
  const nervous = clamp((volatility ?? defaultVolatility) / defaultVolatility, 0.5, 5)
  const thin = clamp((defaultADV / (adv || defaultADV)) ** 0.25, 0.5, 10)
  return (BASE_SPREAD_BPS[assetClass] ?? defaultSpreadBps) * nervous * thin
}

const halfSpread = (market) => (market.price * spreadBps(market)) / 20_000

/**
 * The bid and ask at a moment. The same symbol, bar and second always give the same quote: the
 * midpoint wanders around the bar's price by up to half the distance to the bid or ask.
 *
 * @param {object} market
 * @param {string} market.symbol
 * @param {number} market.price the bar's close, or a model price
 * @param {Date|null} [market.barTs] the bar the price comes from
 * @param {string} [market.assetClass]
 * @param {number|null} [market.volatility] daily, as a fraction
 * @param {number|null} [market.adv] average daily volume
 * @param {Date} at
 * @returns {{ symbol: string, ts: Date, bid: number, ask: number, mid: number, source: string }}
 */
export function quoteAt(market, at) {
  const { symbol, price, barTs = null } = market
  const perDollar = ticksPerDollar(market)
  let bid
  let ask
  if (dealsAtNav(market)) {
    bid = ask = Math.max(1, Math.round(price * perDollar))
  } else {
    const half = halfSpread(market)
    const second = Math.floor(at.getTime() / 1000)
    const random = seededRandom(`quote:${symbol}:${barTs ? new Date(barTs).toISOString() : ''}:${second}`)
    const mid = price + (random() - 0.5) * half
    // Whole ticks, rounded away from the midpoint. The nudge absorbs floating-point error.
    bid = Math.max(1, Math.floor((mid - half) * perDollar + 1e-6))
    ask = Math.max(bid + 1, Math.ceil((mid + half) * perDollar - 1e-6))
  }
  return { symbol, ts: at, bid: bid / perDollar, ask: ask / perDollar, mid: (bid + ask) / 2 / perDollar, source: QUOTE_SOURCE }
}

/**
 * How far an order moves the price against itself, in basis points: permanently, by everything
 * it has traded so far, and temporarily, by the slice trading now.
 */
export function impactBps(market, { quantity, filledBefore = 0, algo }) {
  if (dealsAtNav(market)) return 0
  const { price } = market
  const adv = market.adv || undefined
  const volatility = market.volatility ?? undefined
  const estimate = (q) => estimateTransactionCost({ quantity: q, price, adv, volatility, algo })
  return estimate(filledBefore + quantity).permanentImpactBps + estimate(quantity).temporaryImpactBps
}

/** What a slice pays: a buy from the ask upwards and a sell from the bid downwards. */
export function fillPrice(market, quote, { side, ...slice }) {
  const perDollar = ticksPerDollar(market)
  const move = impactBps(market, slice) / 10_000
  const price = side === 'BUY' ? quote.ask * (1 + move) : quote.bid * (1 - move)
  return Math.max(1, Math.round(price * perDollar)) / perDollar
}

/**
 * The worst price a market order should see while this bar stands, for reserving cash before it
 * trades: the whole order at once, on the least favourable quote.
 */
export function worstPrice(market, { side, quantity }) {
  if (dealsAtNav(market)) return market.price
  const sign = side === 'BUY' ? 1 : -1
  const tick = 1 / ticksPerDollar(market)
  const touch = market.price + sign * (Math.max(1.5 * halfSpread(market), tick) + tick)
  return Math.max(tick, touch * (1 + (sign * impactBps(market, { quantity, algo: 'DIRECT' })) / 10_000) + sign * tick)
}
