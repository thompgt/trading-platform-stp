import { evaluateRisk, DEFAULT_LIMITS } from '../agents/riskEngine.js'
import { notionalCents, applyRate } from '../posttrade/money.js'
import { BROKER_COMMISSION_RATE } from '../posttrade/realtimeSettlement.js'

/**
 * The pre-trade risk gate: decide, before an order exists anywhere but the request, whether
 * this account may place it.
 *
 * Pure — every input is passed in — so the decision for a given order and account state can
 * be reproduced exactly, and the route that gathers those inputs stays separate from the
 * rule that judges them.
 *
 * Checks, in the order a trader would want to hear about them:
 *   1. a price to judge the order at (the limit, or the last bar's close for a market order)
 *   2. buying power: a buy, with its estimated commission, must fit in available cash
 *   3. no short selling: a sell cannot exceed the shares held
 *   4. concentration after the fill, using the same limits as the replay's risk agent
 *
 * @param {object} input
 * @param {'BUY'|'SELL'} input.side
 * @param {number} input.quantity whole shares
 * @param {number|null} input.price dollars per share the order is judged at
 * @param {number} input.cashCents cash available to the account
 * @param {number} input.positionQty shares the account holds in this symbol now
 * @param {string} input.symbol
 * @param {object} [limits]
 * @returns {{ decision: 'ACCEPT'|'REJECT', reasons: string[], alerts: object[], notionalCents: number|null }}
 */
export function evaluatePreTrade(
  { side, quantity, price, cashCents, positionQty, symbol },
  limits = DEFAULT_LIMITS,
) {
  if (price == null || !(price > 0)) {
    return {
      decision: 'REJECT',
      reasons: [
        `No reference price for ${symbol}: a market order needs market data for the symbol ` +
          '(ingest bars first), or send a limit order',
      ],
      alerts: [],
      notionalCents: null,
    }
  }

  const notional = notionalCents(quantity, price)
  const reasons = []
  // A fill has to be worth at least a cent, or there is nothing to post to the ledger.
  if (price < 0.01) reasons.push(`Price ${price} is below the $0.01 minimum`)

  if (side === 'BUY') {
    const required = notional + applyRate(notional, BROKER_COMMISSION_RATE)
    if (required > cashCents) {
      reasons.push(
        `Insufficient buying power: needs ${dollars(required)} including commission, ` +
          `${dollars(cashCents)} available`,
      )
    }
  } else if (quantity > positionQty) {
    reasons.push(`Short selling is not allowed: selling ${quantity} ${symbol}, holding ${positionQty}`)
  }

  // Judge concentration on the position the account would hold if this order filled.
  const postTradeQty = positionQty + (side === 'BUY' ? quantity : -quantity)
  const postTradeCashCents = cashCents + (side === 'BUY' ? -notional : notional)
  const alerts = evaluateRisk(
    {
      symbol,
      cash: postTradeCashCents / 100,
      position: postTradeQty,
      currentPrice: price,
    },
    limits,
  )
  for (const alert of alerts) {
    if (alert.severity === 'high') reasons.push(alert.message)
  }

  return {
    decision: reasons.length > 0 ? 'REJECT' : 'ACCEPT',
    reasons,
    alerts,
    notionalCents: notional,
  }
}

function dollars(cents) {
  return `$${(cents / 100).toFixed(2)}`
}
