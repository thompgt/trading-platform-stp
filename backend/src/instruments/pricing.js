/**
 * Model prices for contracts with no market data of their own. Pure functions of their inputs.
 */

/** Continuously compounded, for options and forwards. */
export const RISK_FREE_RATE = 0.04
const MS_PER_YEAR = 365 * 86_400_000
/** Fewer daily returns than this say too little about volatility to price an option on. */
const MIN_RETURNS = 20
const LOOKBACK_RETURNS = 60

export const yearsUntil = (date, now) => Math.max(0, (date.getTime() - now.getTime()) / MS_PER_YEAR)

/** Annualised volatility of the last 60 daily log returns, or null with too little history. */
export function realisedVolatility(closes) {
  const returns = closes.slice(1).map((c, i) => Math.log(c / closes[i])).slice(-LOOKBACK_RETURNS)
  if (returns.length < MIN_RETURNS) return null
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1)
  return Math.sqrt(variance * 252) || null
}

/** What an option is worth if exercised now. */
export const intrinsicValue = ({ optionRight, strike }, spot) =>
  Math.max(0, optionRight === 'CALL' ? spot - strike : strike - spot)

const density = (x) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)

/** Standard normal distribution function (Abramowitz & Stegun 26.2.17, error below 1e-7). */
function cumulative(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const tail =
    density(x) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return x >= 0 ? 1 - tail : tail
}

/**
 * Black-Scholes price and greeks per unit of the underlying, for European exercise and no
 * dividends. Theta is per calendar day; vega and rho are per percentage point.
 */
export function blackScholes({ optionRight, strike, spot, years, volatility, rate = RISK_FREE_RATE }) {
  const call = optionRight === 'CALL'
  if (years <= 0) {
    const price = intrinsicValue({ optionRight, strike }, spot)
    return { price, delta: price > 0 ? (call ? 1 : -1) : 0, gamma: 0, vega: 0, theta: 0, rho: 0 }
  }
  const sqrtT = Math.sqrt(years)
  const d1 = (Math.log(spot / strike) + (rate + volatility ** 2 / 2) * years) / (volatility * sqrtT)
  const d2 = d1 - volatility * sqrtT
  const discounted = strike * Math.exp(-rate * years)
  const sign = call ? 1 : -1
  return {
    price: Math.max(0, sign * (spot * cumulative(sign * d1) - discounted * cumulative(sign * d2))),
    delta: sign * cumulative(sign * d1),
    gamma: density(d1) / (spot * volatility * sqrtT),
    vega: (spot * density(d1) * sqrtT) / 100,
    theta: ((-spot * density(d1) * volatility) / (2 * sqrtT) - sign * rate * discounted * cumulative(sign * d2)) / 365,
    rho: (sign * discounted * years * cumulative(sign * d2)) / 100,
  }
}

/** The price today for delivery later: the spot price carried at the risk-free rate. */
export const forwardPrice = ({ spot, years, rate = RISK_FREE_RATE }) => spot * Math.exp(rate * years)
