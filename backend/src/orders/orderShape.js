/**
 * The order as the API and the event stream show it.
 *
 * The tables store per-share prices as integer micro-dollars and quantities as NUMERIC
 * (which node-postgres returns as strings, deliberately — see db/postgres.js). Callers get
 * dollars and numbers, converted in exactly one place so a price can never be scaled twice
 * or not at all.
 */

const MICROS_PER_DOLLAR = 1_000_000

/** Dollars → integer micro-dollars, the unit of every price column. */
export function toMicros(dollars) {
  if (dollars == null) return null
  return Math.round(dollars * MICROS_PER_DOLLAR)
}

/** Integer micro-dollars (number, bigint or numeric string) → dollars. */
export function fromMicros(micros) {
  if (micros == null) return null
  return Number(micros) / MICROS_PER_DOLLAR
}

/** A row from `orders` → the API's camelCase order. */
export function toApiOrder(row) {
  return {
    id: row.id,
    clientOrderId: row.client_order_id,
    accountId: row.account_id,
    symbol: row.symbol,
    side: row.side,
    orderType: row.order_type,
    timeInForce: row.time_in_force,
    quantity: Number(row.quantity),
    limitPrice: fromMicros(row.limit_price),
    status: row.status,
    filledQuantity: Number(row.filled_quantity ?? 0),
    avgFillPrice: fromMicros(row.avg_fill_price),
    arrivalPrice: fromMicros(row.arrival_mid),
    expiresAt: toIso(row.expires_at),
    lotIds: row.lot_ids ?? null,
    version: row.version,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

/** A row from `order_events` → the API's lifecycle event. */
export function toApiOrderEvent(row) {
  return {
    sequence: row.sequence,
    eventType: row.event_type,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actor: row.actor,
    payload: row.payload,
    occurredAt: toIso(row.occurred_at),
  }
}

function toIso(value) {
  if (value == null) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

/** Every column `toApiOrder` reads, for RETURNING and SELECT lists. */
export const ORDER_COLUMNS = `id, client_order_id, account_id, symbol, side, order_type, time_in_force,
  quantity, limit_price, status, filled_quantity, avg_fill_price, arrival_mid, expires_at, lot_ids, version, created_at, updated_at`
