import { evaluateRisk, DEFAULT_LIMITS } from '../agents/riskEngine.js'
import { isDerivative, isMargined, untradableReason } from '../instruments/instrument.js'
import { marginCents } from '../instruments/margin.js'
import { computeFees } from '../posttrade/fees.js'
import { formatDollars, valueCents } from '../posttrade/money.js'

/** How far through the market a limit may be. Options are priced by a model, so they get more room. */
export const PRICE_COLLAR = 0.1
export const OPTION_PRICE_COLLAR = 0.5

/**
 * The pre-trade risk gate: decide, before an order exists anywhere but the request, whether
 * this account may place it.
 *
 * Pure — every input is passed in — so the decision for a given order and account state can
 * be reproduced exactly, and the route that gathers those inputs stays separate from the
 * rule that judges them.
 *
 * Checks, in the order a trader would want to hear about them:
 *   0. trading has not been stopped
 *   1. the instrument is known and can be traded, and there is a recent market price to judge by
 *   2. a limit is not so far through the market that it can only be a mistake
 *   3. the order is not larger than the most one may be worth, and its symbol is not off limits
 *   4. shares are not sold short; contracts may be, against margin
 *   5. buying power covers the cost or margin, with fees
 *   6. concentration, counting everything the account holds, unless the order reduces the position
 *
 * @param {object} input
 * @param {string} input.symbol
 * @param {object|null} input.instrument
 * @param {'BUY'|'SELL'} input.side
 * @param {number} input.quantity whole shares or contracts
 * @param {number|null} [input.limitPrice] dollars per unit; none for a market order
 * @param {number|null} input.marketPrice
 * @param {number|null} [input.expectedPrice] what a market order may pay once its spread and impact are counted
 * @param {string|null} [input.haltReason] why trading is stopped, when it is
 * @param {{ symbol: string, reason: string }|null} [input.restriction] what puts the symbol off limits; reducing a position is still allowed
 * @param {number|null} [input.maxOrderCents] the most one order may be worth; none when empty or 0
 * @param {number} [input.orderQuantity] the whole order's, when only its unfilled part is being judged
 * @param {string|null} [input.stalePriceDate] the price's date, when it is too old to trade on
 * @param {number|null} [input.underlyingPrice] for an option
 * @param {number} input.availableCents what the account can still commit
 * @param {number} input.equityCents what the whole account is worth
 * @param {{ quantity: number, marginCents: number, pendingBuy: number, pendingSell: number }} input.position
 * @param {string} input.today YYYY-MM-DD
 * @param {object} [limits]
 * @returns {{ decision: 'ACCEPT'|'REJECT', reasons: string[], alerts: object[], notionalCents: number|null, reservedCents: number, fees: object|null, positionAfter: number|null, concentrationAfter: number|null }}
 */
export function evaluatePreTrade(input, limits = DEFAULT_LIMITS) {
  const { symbol, instrument, side, quantity, limitPrice = null, marketPrice, expectedPrice = null, underlyingPrice = null } = input
  const { availableCents, equityCents, position, today, haltReason = null, stalePriceDate = null } = input
  const { restriction = null, maxOrderCents = null, orderQuantity = quantity } = input
  const refuse = (reason) => ({ decision: 'REJECT', reasons: [reason], alerts: [], notionalCents: null, reservedCents: 0, fees: null, positionAfter: null, concentrationAfter: null })

  if (haltReason) return refuse(`Trading is stopped: ${haltReason}`)
  if (!instrument) return refuse(`Unknown symbol ${symbol}: fetch its market data, or add it as an instrument, first`)
  const untradable = untradableReason(instrument, today)
  if (untradable) return refuse(untradable)
  if (!(marketPrice > 0)) {
    return refuse(
      isDerivative(instrument) && instrument.underlying
        ? `No price for ${symbol}: fetch at least 21 daily bars for ${instrument.underlying} first`
        : `No market price for ${symbol}: fetch its market data first`,
    )
  }
  if (stalePriceDate) {
    return refuse(`The latest ${instrument.underlying ?? symbol} price is from ${stalePriceDate}, too old to trade on: fetch its market data first`)
  }

  const { multiplier, assetClass } = instrument
  const buying = side === 'BUY'
  const price = limitPrice ?? expectedPrice ?? marketPrice
  const notional = valueCents(quantity, price, multiplier)
  const reasons = []
  // A fill has to be worth at least a cent, or there is nothing to post to the ledger.
  if (price < 0.01) reasons.push(`Price ${price} is below the $0.01 minimum`)

  if (limitPrice != null) {
    const collar = assetClass === 'OPTION' ? OPTION_PRICE_COLLAR : PRICE_COLLAR
    const through = buying ? limitPrice / marketPrice - 1 : 1 - limitPrice / marketPrice
    if (through > collar + 1e-9) {
      reasons.push(
        `Limit $${limitPrice} is ${(through * 100).toFixed(0)}% ${buying ? 'above' : 'below'} the market ` +
          `($${Number(marketPrice.toFixed(4))}): the most allowed is ${collar * 100}%`,
      )
    }
  }

  const orderCents = valueCents(orderQuantity, price, multiplier)
  if (maxOrderCents && orderCents > maxOrderCents) {
    reasons.push(
      `The order is worth ${formatDollars(orderCents)} and the most allowed is ${formatDollars(maxOrderCents)}: ` +
        'send a smaller one, or raise MAX_ORDER_VALUE',
    )
  }

  // Trading against the position closes it; only what is left over opens a new one.
  const closable = Math.max(0, buying ? -position.quantity - position.pendingBuy : position.quantity - position.pendingSell)
  const closing = Math.min(quantity, closable)
  const opening = quantity - closing
  if (restriction && opening > 0) {
    reasons.push(`${restriction.symbol} is on your restricted list (${restriction.reason}): only orders that reduce a position are allowed`)
  }
  if (!buying && opening > 0 && !isDerivative(instrument)) {
    reasons.push(`Short selling is not allowed: selling ${quantity} ${symbol}, holding ${closable}`)
  }

  const fees = computeFees({ side, qty: quantity, grossCents: notional, assetClass })
  const openingMargin = marginCents(instrument, buying ? opening : -opening, { price, underlyingPrice })
  const releasedMargin =
    closing > 0 ? Math.floor((position.marginCents * closing) / Math.abs(position.quantity)) : 0
  let needed
  if (isMargined(instrument)) needed = openingMargin + fees.totalCents - releasedMargin
  else if (buying) needed = notional + fees.totalCents - releasedMargin
  else needed = opening === 0 ? 0 : openingMargin + fees.totalCents - valueCents(opening, price, multiplier)
  const reservedCents = Math.max(0, needed)
  if (reservedCents > Math.max(0, availableCents)) {
    const including = openingMargin > 0 ? 'margin and commission' : 'commission'
    reasons.push(
      `Insufficient buying power: needs ${formatDollars(reservedCents)} including ${including}, ` +
        `${formatDollars(availableCents)} available`,
    )
  }

  // Judged on the position the account would hold if this and its other orders this way filled.
  const before = position.quantity + (buying ? position.pendingBuy : -position.pendingSell)
  const positionAfter = before + (buying ? quantity : -quantity)
  const after = Math.abs(positionAfter)
  const alerts = evaluateRisk(
    {
      symbol,
      cash: (equityCents - valueCents(after, marketPrice, multiplier)) / 100,
      position: after * multiplier,
      currentPrice: marketPrice,
    },
    limits,
  )
  // Getting smaller is always allowed: refusing it would trap the account in the position.
  if (after > Math.abs(before)) {
    for (const alert of alerts) if (alert.severity === 'high') reasons.push(alert.message)
  }

  return {
    decision: reasons.length > 0 ? 'REJECT' : 'ACCEPT',
    reasons,
    alerts,
    notionalCents: notional,
    reservedCents,
    fees,
    positionAfter,
    concentrationAfter: equityCents > 0 ? valueCents(after, marketPrice, multiplier) / equityCents : null,
  }
}
