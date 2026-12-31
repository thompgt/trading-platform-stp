import { worstPrice } from '../execution/quoteModel.js'
import { marketOf } from '../instruments/quotes.js'
import { accountExposure } from '../books/exposure.js'
import { isoDate, isStalePrice, marketDate } from '../posttrade/calendar.js'
import { evaluatePreTrade } from './preTradeRisk.js'
import { restrictionOn } from './restrictions.js'

/**
 * Gather what the pre-trade gate needs and run it, with the account row locked: buying power is
 * read, judged and spent in one transaction, so two orders cannot both spend the same cash.
 *
 * @param {object} tx
 * @param {{ accountId, symbol, side, quantity, limitPrice }} order
 * @param {Map<string, object>} quotes for the order's symbol and everything the account holds
 * @param {{ exceptOrderId?: string, haltReason?: string, limits?: { maxOrderCents: number }, orderQuantity?: number }} [options]
 *   `orderQuantity` is the whole order's, when `order.quantity` is only its unfilled part
 * @returns {Promise<{ risk: object, facts: object }>} the decision, and the figures it rested on
 */
export async function judgeOrder(tx, order, quotes, { exceptOrderId, haltReason, limits, orderQuantity } = {}) {
  const exposure = await accountExposure(tx, order.accountId, quotes, { exceptOrderId })
  const quote = quotes.get(order.symbol)
  const position = exposure.positionIn(order.symbol)
  const risk = evaluatePreTrade({
    symbol: order.symbol,
    side: order.side,
    quantity: order.quantity,
    limitPrice: order.limitPrice ?? null,
    instrument: quote?.instrument ?? null,
    marketPrice: quote?.price ?? null,
    expectedPrice: quote?.price > 0 ? worstPrice(marketOf(quote), order) : null,
    stalePriceDate: quote?.asOf && isStalePrice(quote.asOf) ? isoDate(quote.asOf) : null,
    underlyingPrice: quote?.underlyingPrice ?? null,
    availableCents: exposure.availableCents,
    equityCents: exposure.equityCents,
    position,
    today: marketDate(),
    haltReason,
    restriction: await restrictionOn(tx, quote?.instrument),
    maxOrderCents: limits?.maxOrderCents,
    orderQuantity,
  })
  return {
    risk,
    facts: {
      decision: risk.decision,
      reasons: risk.reasons,
      alerts: risk.alerts,
      referencePrice: quote?.price ?? null,
      notionalCents: risk.notionalCents,
      reservedCents: risk.reservedCents,
      availableCashCents: exposure.availableCents,
      equityCents: exposure.equityCents,
      heldQuantity: position.quantity,
    },
  }
}
