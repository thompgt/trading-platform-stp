/** Checks on an order against what its account has already sent, before pre-trade risk judges it. */

/** Order limits when none are configured; see MAX_ORDER_VALUE and MAX_ORDERS_PER_MINUTE. */
export const DEFAULT_ORDER_LIMITS = { maxOrderCents: 50_000_000, maxPerMinute: 30 }

/** How long an identical order counts as a likely slip. */
export const DUPLICATE_WINDOW_MINUTES = 5

/**
 * Why the account must wait before sending another order, or null. Counts orders on record,
 * accepted or not, so a program stuck in a loop is slowed whatever it sends.
 */
export async function rateProblem(tx, accountId, { maxPerMinute }) {
  if (!maxPerMinute) return null
  const { sent } = await tx.one(
    `SELECT count(*)::int AS sent FROM orders WHERE account_id = $1 AND created_at > clock_timestamp() - interval '1 minute'`,
    [accountId],
  )
  return sent >= maxPerMinute
    ? `${accountId} has sent ${sent} orders in the last minute and the limit is ${maxPerMinute}: wait a moment, or raise MAX_ORDERS_PER_MINUTE`
    : null
}

/** An order on the same terms sent in the last few minutes and still standing, or null. */
export async function recentDuplicate(tx, { accountId, symbol, side, orderType, quantity, limitMicros }) {
  const [row] = await tx.query(
    `SELECT id, client_order_id, status, created_at FROM orders
      WHERE account_id = $1 AND symbol = $2 AND side = $3 AND order_type = $4 AND quantity = $5
        AND limit_price IS NOT DISTINCT FROM $6::bigint AND status NOT IN ('REJECTED', 'CANCELLED', 'EXPIRED')
        AND created_at > clock_timestamp() - make_interval(mins => $7)
      ORDER BY created_at DESC LIMIT 1`,
    [accountId, symbol, side, orderType, quantity, limitMicros, DUPLICATE_WINDOW_MINUTES],
  )
  return row ? { id: row.id, clientOrderId: row.client_order_id, status: row.status, createdAt: row.created_at.toISOString() } : null
}

export const duplicateWarning = ({ clientOrderId }) =>
  `This looks like a duplicate: ${clientOrderId}, sent in the last ${DUPLICATE_WINDOW_MINUTES} minutes, has the same terms`

/** Why the named tax lots cannot cover the sale, or null when they can. */
export async function lotProblem(tx, { accountId, symbol, quantity, lotIds }) {
  if (!lotIds) return null
  const lots = await tx.query(
    `SELECT id, remaining FROM tax_lots WHERE id = ANY($1::uuid[]) AND account_id = $2 AND symbol = $3 AND remaining > 0`,
    [lotIds, accountId, symbol],
  )
  if (lots.length < new Set(lotIds).size) return `Some of those lots are not open ${symbol} lots on this account`
  const held = lots.reduce((sum, lot) => sum + Number(lot.remaining), 0)
  return held < quantity ? `Those lots hold ${held} ${symbol}, fewer than the ${quantity} being sold` : null
}
