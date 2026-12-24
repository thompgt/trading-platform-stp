import { applyRate, valueCents } from '../posttrade/money.js'
import { isMargined } from './instrument.js'

/**
 * Cash an account must hold against a position of `quantity` contracts (negative when short).
 *
 * Futures, forwards and CFDs: a share of the notional. A written option: the usual exchange
 * minimum, which is its price plus the greater of 20% of the underlying less the amount it is
 * out of the money, and 10% of the underlying (of the strike, for a put). Everything else was
 * paid for in full and needs none.
 */
export function marginCents(instrument, quantity, { price, underlyingPrice }) {
  const { multiplier, marginRate, optionRight, strike } = instrument
  if (isMargined(instrument)) return applyRate(valueCents(Math.abs(quantity), price, multiplier), marginRate)
  if (instrument.assetClass !== 'OPTION' || quantity >= 0) return 0
  const put = optionRight === 'PUT'
  const outOfTheMoney = Math.max(0, put ? underlyingPrice - strike : strike - underlyingPrice)
  const perUnit =
    price + Math.max(0.2 * underlyingPrice - outOfTheMoney, 0.1 * (put ? strike : underlyingPrice))
  return valueCents(-quantity, perUnit, multiplier)
}
