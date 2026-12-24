import { fromMicros } from '../orders/orderShape.js'

/** Bought outright: the position is worth its market value. */
export const PAID_CLASSES = ['EQUITY', 'ETF', 'FUND', 'FX', 'CRYPTO']
/** Nothing is paid up front: margin is held and gains and losses are settled in cash daily. */
export const MARGINED_CLASSES = ['FUTURE', 'FORWARD', 'CFD']
export const DERIVATIVE_CLASSES = ['OPTION', ...MARGINED_CLASSES]
export const ASSET_CLASSES = [...PAID_CLASSES, 'INDEX', ...DERIVATIVE_CLASSES]

export const isMargined = ({ assetClass }) => MARGINED_CLASSES.includes(assetClass)
export const isDerivative = ({ assetClass }) => DERIVATIVE_CLASSES.includes(assetClass)

/** A row from `instruments` → the API's instrument. */
export function toInstrument(row) {
  return {
    symbol: row.symbol,
    name: row.name,
    assetClass: row.asset_class,
    currency: row.currency,
    exchange: row.exchange,
    multiplier: Number(row.multiplier),
    priceSymbol: row.price_symbol,
    underlying: row.underlying,
    optionRight: row.option_right,
    strike: fromMicros(row.strike_micros),
    expiresOn: row.expires_on,
    impliedVol: row.implied_vol == null ? null : Number(row.implied_vol),
    marginRate: row.margin_rate == null ? null : Number(row.margin_rate),
    status: row.status,
    listedOn: row.listed_on,
  }
}

/** Every column `toInstrument` reads. Dates as text: a DATE has no time zone to convert. */
export const INSTRUMENT_COLUMNS = `symbol, name, asset_class, currency, exchange, multiplier, price_symbol, underlying,
  option_right, strike_micros, expires_on::text AS expires_on, implied_vol, margin_rate, status, listed_on::text AS listed_on`

/** Why this instrument cannot be traded on `today` (YYYY-MM-DD), or null when it can. */
export function untradableReason(instrument, today) {
  const { symbol, assetClass, currency, status, expiresOn, marginRate } = instrument
  if (assetClass === 'INDEX') return `${symbol} is an index: trade a fund, option or future on it instead`
  if (assetClass === 'FUTURE' && !(marginRate > 0)) return `${symbol} is a continuous price series: add a dated contract priced from it`
  if (currency !== 'USD') return `${symbol} trades in ${currency}, and accounts are in USD only`
  if (status === 'EXPIRED' || (expiresOn && expiresOn < today)) return `${symbol} expired on ${expiresOn}`
  return null
}

/** The OCC symbol for a listed option: AAPL260116C00150000. */
export function occSymbol({ underlying, expiresOn, optionRight, strike }) {
  const date = expiresOn.slice(2).replaceAll('-', '')
  return `${underlying}${date}${optionRight[0]}${String(Math.round(strike * 1000)).padStart(8, '0')}`
}
