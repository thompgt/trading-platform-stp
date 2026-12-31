import { httpError } from '../middleware/errors.js'
import { judgeOrder } from './judge.js'
import { haltInForce } from './tradingHalt.js'
import { ORDER_COLUMNS, toApiOrder, toMicros } from './orderShape.js'
import { ConcurrentModificationError, canTransition, recordOrderEvent, transitionOrder } from './stateMachine.js'

const OPEN = ['WORKING', 'PARTIALLY_FILLED']
const notFound = (id) => httpError(404, `Order ${id} not found`, { kind: 'not_found' })
const lockOrder = (tx, id) => tx.one(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 FOR UPDATE`, [id])

/**
 * Pull an order out of the market. Whatever has already filled stays and settles as usual.
 * Cancelling a cancelled order returns it unchanged, so a retry is safe.
 */
export function cancelOrder(pg, id, { actor, reason = null }) {
  return pg.transaction(async (tx) => {
    const order = await lockOrder(tx, id)
    if (!order) throw notFound(id)
    if (order.status === 'CANCELLED') return toApiOrder(order)
    if (!canTransition(order.status, 'CANCELLED')) {
      throw httpError(409, `Order is ${order.status} and can no longer be cancelled`, { kind: 'not_cancellable' })
    }
    return toApiOrder(await transitionOrder(tx, order, 'CANCELLED', { actor, payload: reason ? { reason } : {} }))
  })
}

/**
 * Change an open order's total quantity, its limit price, or both. The new terms face the same
 * risk gate a new order would, for the part still unfilled; if they fail, the order carries on
 * as it was and the refusal is on its record.
 *
 * @param {object} pg
 * @param {(symbols: string[]) => Promise<Map<string, object>>} loadQuotes
 * @param {string} id
 * @param {{ quantity?: number, limitPrice?: number, version?: number }} changes `version` is the one
 *   the caller was looking at; if the order has moved on since, nothing is changed
 * @returns {Promise<{ order: object, risk: object }>}
 */
export async function amendOrder(pg, loadQuotes, id, changes, { actor, limits }) {
  const target = await pg.one('SELECT account_id, symbol FROM orders WHERE id = $1', [id])
  if (!target) throw notFound(id)
  const quotes = await loadQuotes(target.account_id, target.symbol)

  return pg.transaction(async (tx) => {
    const halt = await haltInForce(tx)
    // Account before order, the order every writer takes them in.
    await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [target.account_id])
    const row = await lockOrder(tx, id)
    const order = toApiOrder(row)
    if (!OPEN.includes(order.status)) {
      throw httpError(409, `Order is ${order.status} and can no longer be amended`, { kind: 'not_amendable' })
    }
    if (changes.version != null && changes.version !== order.version) throw new ConcurrentModificationError(id)
    if (changes.limitPrice != null && order.orderType === 'MARKET') {
      throw httpError(400, 'A market order has no limit price to amend', { kind: 'invalid_request' })
    }

    const quantity = changes.quantity ?? order.quantity
    const limitPrice = changes.limitPrice ?? order.limitPrice
    const open = quantity - order.filledQuantity
    if (open <= 0) {
      throw httpError(422, `${order.filledQuantity} already filled: the new quantity must be higher, or cancel the rest`, {
        kind: 'below_filled',
      })
    }
    if (quantity === order.quantity && limitPrice === order.limitPrice) return { order, risk: { decision: 'ACCEPT', reasons: [] } }

    const { risk, facts } = await judgeOrder(tx, { ...order, quantity: open, limitPrice }, quotes, {
      exceptOrderId: id, haltReason: halt?.reason, limits, orderQuantity: quantity,
    })
    const from = { quantity: order.quantity, limitPrice: order.limitPrice }
    const event = { fromStatus: order.status, toStatus: order.status, actor, payload: { from, to: { quantity, limitPrice }, ...facts } }
    if (risk.decision === 'REJECT') {
      await recordOrderEvent(tx, row, { ...event, eventType: 'ORDER_AMEND_REJECTED' })
      return { order, risk }
    }
    const updated = await tx.one(
      `UPDATE orders SET quantity = $1, limit_price = $2, reserved_cents = $3, version = version + 1, updated_at = now()
        WHERE id = $4 RETURNING ${ORDER_COLUMNS}`,
      // The hold is stored for the whole order and released as it fills; this makes the unfilled
      // part of it what was just judged.
      [quantity, toMicros(limitPrice), Math.ceil((risk.reservedCents * quantity) / open), id],
    )
    await recordOrderEvent(tx, updated, { ...event, eventType: 'ORDER_AMENDED' })
    return { order: toApiOrder(updated), risk }
  })
}
