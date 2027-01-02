import { httpError } from '../middleware/errors.js'
import { marketOf } from '../instruments/quotes.js'
import { worstPrice } from '../execution/quoteModel.js'
import { isMarketable } from '../pipeline/executionRules.js'
import { isMarketOpen, nextSessionOpen } from '../posttrade/calendar.js'
import { fromCents, valueCents } from '../posttrade/money.js'
import { duplicateWarning, lotProblem, rateProblem, recentDuplicate } from './intake.js'
import { judgeOrder } from './judge.js'
import { toMicros } from './orderShape.js'
import { haltInForce } from './tradingHalt.js'

/**
 * What an order would cost and whether it would be accepted, without placing it or leaving any
 * record. The same checks as a real submission, so the answers agree until the account or the
 * market moves.
 *
 * @returns {Promise<{ decision: 'ACCEPT'|'REJECT', reasons: string[], warnings: string[], estimate: object|null, marketOpen: boolean|null, nextOpen: string|null }>}
 *   `estimate` is in dollars, and null when there is no price to work from
 */
export function previewOrder(pg, order, quotes, limits, { now = new Date() } = {}) {
  return pg.transaction(async (tx) => {
    const halt = await haltInForce(tx)
    if (!(await tx.one('SELECT 1 AS ok FROM accounts WHERE id = $1', [order.accountId]))) {
      throw httpError(422, `Unknown account ${order.accountId}`, { kind: 'unknown_account' })
    }
    const { risk, facts } = await judgeOrder(tx, order, quotes, { haltReason: halt?.reason, limits })
    const reasons = [...risk.reasons, await rateProblem(tx, order.accountId, limits), await lotProblem(tx, order)].filter(Boolean)
    const duplicate = await recentDuplicate(tx, { ...order, limitMicros: toMicros(order.limitPrice) })
    const warnings = [
      ...(duplicate ? [duplicateWarning(duplicate)] : []),
      ...risk.alerts.map((a) => a.message).filter((message) => !reasons.includes(message)),
    ]
    const quote = quotes.get(order.symbol)
    const assetClass = quote?.instrument.assetClass
    const marketOpen = assetClass ? isMarketOpen(now, assetClass) : null
    return {
      decision: reasons.length > 0 ? 'REJECT' : 'ACCEPT',
      reasons,
      warnings,
      estimate: risk.notionalCents == null ? null : estimate(order, quote, risk, facts),
      marketOpen,
      nextOpen: marketOpen === false ? nextSessionOpen(now, assetClass).toISOString() : null,
    }
  })
}

function estimate(order, quote, risk, facts) {
  const marketable = isMarketable(order, quote.price)
  // An order that would trade now pays the spread and moves the price, but never past its limit.
  // One that would rest is priced at its limit, which costs nothing against the market.
  const worst = worstPrice(marketOf(quote), order)
  const buying = order.side === 'BUY'
  const price = !marketable ? order.limitPrice : order.limitPrice == null ? worst : buying ? Math.min(worst, order.limitPrice) : Math.max(worst, order.limitPrice)
  const { multiplier } = quote.instrument
  return {
    marketPrice: quote.price,
    price,
    marketable,
    value: fromCents(valueCents(order.quantity, price, multiplier)),
    spreadAndImpact: marketable ? Math.max(0, fromCents(valueCents(order.quantity, buying ? price - quote.price : quote.price - price, multiplier))) : 0,
    commission: fromCents(risk.fees.commissionCents),
    regulatoryFees: fromCents(risk.fees.secFeeCents + risk.fees.tafFeeCents),
    buyingPower: fromCents(facts.availableCashCents),
    buyingPowerHeld: fromCents(risk.reservedCents),
    positionBefore: facts.heldQuantity,
    positionAfter: risk.positionAfter,
    concentrationAfter: risk.concentrationAfter,
  }
}
