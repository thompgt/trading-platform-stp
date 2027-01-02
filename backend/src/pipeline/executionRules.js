import { isStalePrice, marketDate } from '../posttrade/calendar.js'

/**
 * The decisions executeOrder.js makes, with no database. Each returns what should happen to the
 * order: `EXPIRE`, `CANCEL`, `REST` (leave it working for a later try) or `TRADE`.
 */

/** Whether a limit order would trade at the current price. Market orders always would. */
export function isMarketable({ side, limitPrice }, marketPrice) {
  if (limitPrice == null) return true
  return side === 'BUY' ? marketPrice <= limitPrice : marketPrice >= limitPrice
}

/** An order that may not wait is cancelled when it cannot trade; any other rests. */
const wait = (order, reason) =>
  ['IOC', 'FOK'].includes(order.timeInForce) ? { action: 'CANCEL', reason } : { action: 'REST', reason }

/**
 * Whether an open order may trade at all at this moment.
 *
 * @param {object} order as the API shows it
 * @param {object|undefined} quote from instruments/quotes.js
 * @param {{ now: Date, isOpen: (now: Date, assetClass: string) => boolean }} market
 */
export function mayTrade(order, quote, { now, isOpen }) {
  const contractEnd = quote?.instrument.expiresOn
  if (contractEnd && contractEnd < marketDate(now)) return { action: 'EXPIRE', reason: 'The contract has expired' }
  if (order.expiresAt && new Date(order.expiresAt) <= now) return { action: 'EXPIRE', reason: 'DAY order not filled by the close' }
  // Nothing to judge by yet, so even an IOC order waits for a price.
  if (quote?.price == null) return { action: 'REST', reason: 'No price' }
  if (!isOpen(now, quote.instrument.assetClass)) return wait(order, `The market is closed, so an ${order.timeInForce} order cannot trade`)
  if (quote.asOf && isStalePrice(quote.asOf, now)) return wait(order, 'The latest price is too old to trade on')
  if (!isMarketable(order, quote.price)) return wait(order, `${order.timeInForce} order not marketable`)
  return { action: 'TRADE' }
}

/** Units of a bar's volume still open to fills. Without a published volume there is no limit. */
export function availableVolume({ volume, participation, used }) {
  return volume == null ? Infinity : Math.max(0, Math.floor(volume * participation) - used)
}

/** How much of the order trades now. A FOK order trades completely or not at all. */
export function tradableQuantity(order, available) {
  const wanted = order.quantity - order.filledQuantity
  if (available <= 0 || (order.timeInForce === 'FOK' && available < wanted)) return wait(order, `Only ${available} available in the market`)
  return { action: 'TRADE', quantity: Math.min(wanted, available) }
}

/** Why the rest of an order that traded in part is cancelled, or null if it may go on. */
export const remainderCancelled = (order, filled, available) =>
  filled < order.quantity && ['IOC', 'FOK'].includes(order.timeInForce)
    ? `${order.timeInForce} remainder: only ${available} available in the market`
    : null
