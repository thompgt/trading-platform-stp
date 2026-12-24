import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { ORDER_COLUMNS, toApiOrder } from './orderShape.js'

export class InvalidStateTransitionError extends Error {
  constructor(fromStatus, toStatus) {
    super(`Order cannot move from ${fromStatus} to ${toStatus}`)
    this.name = 'InvalidStateTransitionError'
    this.kind = 'invalid_transition'
    this.status = 422
    this.fromStatus = fromStatus
    this.toStatus = toStatus
  }
}

export class ConcurrentModificationError extends Error {
  constructor(orderId) {
    super(`Order ${orderId} was changed by someone else; reload it and retry`)
    this.name = 'ConcurrentModificationError'
    this.kind = 'concurrent_modification'
    this.status = 409
  }
}

/** The only state changes an order may make. Anything else throws. */
export const ALLOWED_TRANSITIONS = {
  NEW: ['PENDING_RISK', 'REJECTED'],
  PENDING_RISK: ['WORKING', 'REJECTED'],
  WORKING: ['PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'EXPIRED'],
  PARTIALLY_FILLED: ['PARTIALLY_FILLED', 'FILLED', 'CANCELLED', 'EXPIRED'],
  FILLED: ['ALLOCATED'],
  ALLOCATED: ['SETTLED'],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
  SETTLED: [],
}

export function canTransition(fromStatus, toStatus) {
  return (ALLOWED_TRANSITIONS[fromStatus] ?? []).includes(toStatus)
}

/**
 * Append one event to an order's lifecycle and to the outbox, inside the caller's
 * transaction. `sequence` is the next number for this order; callers hold the order's row
 * lock (they have just inserted or updated it), so two writers cannot pick the same one —
 * and if they somehow did, `order_event_sequence_unique` refuses the second.
 */
export async function recordOrderEvent(tx, order, { eventType, fromStatus, toStatus, actor, payload = {} }) {
  const [{ sequence }] = await tx.query(
    `INSERT INTO order_events (order_id, sequence, event_type, from_status, to_status, payload, actor)
     VALUES ($1, (SELECT COALESCE(max(sequence), 0) + 1 FROM order_events WHERE order_id = $1),
             $2, $3, $4, $5, $6)
     RETURNING sequence`,
    [order.id, eventType, fromStatus, toStatus, JSON.stringify(payload), actor],
  )

  await insertOutboxEvent(tx, {
    topic: TOPICS.ORDERS_EVENTS,
    aggregateType: 'order',
    aggregateId: order.id,
    eventType,
    payload: { sequence, fromStatus, toStatus, actor, ...payload, order: toApiOrder(order) },
  })

  return sequence
}

/**
 * Move an order to `targetStatus`: check the transition is legal, update it only if nobody
 * else has since (optimistic concurrency on `version`), and record the event. All inside the
 * caller's transaction, so the state change, the audit trail and the outbox event commit
 * together or not at all.
 *
 * @param {object} tx transaction handle from `pg.transaction()`
 * @param {{ id: string, status: string, version: number }} order the row as last read
 * @param {string} targetStatus
 * @param {object} options
 * @param {string} options.actor who or what made the change
 * @param {object} [options.payload] extra event detail (risk reasons, fill details)
 * @returns {Promise<object>} the updated `orders` row
 */
export async function transitionOrder(tx, order, targetStatus, { actor, payload = {} }) {
  if (!canTransition(order.status, targetStatus)) {
    throw new InvalidStateTransitionError(order.status, targetStatus)
  }

  const updated = await tx.one(
    `UPDATE orders
        SET status = $1, version = version + 1, updated_at = now()
      WHERE id = $2 AND version = $3
      RETURNING ${ORDER_COLUMNS}`,
    [targetStatus, order.id, order.version],
  )
  if (!updated) throw new ConcurrentModificationError(order.id)

  await recordOrderEvent(tx, updated, {
    eventType: `ORDER_${targetStatus}`,
    fromStatus: order.status,
    toStatus: targetStatus,
    actor,
    payload,
  })

  return updated
}
