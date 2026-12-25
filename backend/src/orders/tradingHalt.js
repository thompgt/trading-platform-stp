import { isMarketOpen, nextSessionOpen } from '../posttrade/calendar.js'
import { httpError } from '../middleware/errors.js'
import { ORDER_COLUMNS } from './orderShape.js'
import { transitionOrder } from './stateMachine.js'

const HALT_LOCK = `hashtextextended('trading-halt', 2)`
const COLUMNS = 'id, reason, halted_by, halted_at, cancelled_orders, resumed_by, resumed_at'

const toHalt = (row) => row && {
  id: row.id, reason: row.reason, haltedBy: row.halted_by, haltedAt: row.halted_at.toISOString(),
  cancelledOrders: row.cancelled_orders, resumedBy: row.resumed_by, resumedAt: row.resumed_at?.toISOString() ?? null,
}

const currentHalt = (db) => db.one(`SELECT ${COLUMNS} FROM trading_halts WHERE resumed_at IS NULL`)

/**
 * The halt in force, or null. Called by whatever puts an order in the market, before it locks
 * anything else: the shared lock makes a halt wait for this order to commit, so that it is
 * there to be cancelled, and makes later orders wait for the halt.
 */
export async function haltInForce(tx) {
  await tx.query(`SELECT pg_advisory_xact_lock_shared(${HALT_LOCK})`)
  return toHalt(await currentHalt(tx))
}

/**
 * The kill switch: refuse every new order and amendment, and cancel every open order, in one
 * transaction. Fills already made settle as usual. Repeating it changes nothing.
 */
export function haltTrading(pg, { actor, reason }) {
  return pg.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(${HALT_LOCK})`)
    const existing = await currentHalt(tx)
    if (existing) return toHalt(existing)
    const open = await tx.query(
      `SELECT ${ORDER_COLUMNS} FROM orders WHERE status IN ('WORKING', 'PARTIALLY_FILLED') ORDER BY id FOR UPDATE`,
    )
    for (const order of open) {
      await transitionOrder(tx, order, 'CANCELLED', { actor, payload: { reason: `Trading halted: ${reason}` } })
    }
    return toHalt(await tx.one(
      `INSERT INTO trading_halts (reason, halted_by, cancelled_orders) VALUES ($1, $2, $3) RETURNING ${COLUMNS}`,
      [reason, actor, open.length],
    ))
  })
}

/** Accept orders again. Cancelled ones stay cancelled. */
export async function resumeTrading(pg, { actor }) {
  const row = await pg.one(
    `UPDATE trading_halts SET resumed_by = $1, resumed_at = now() WHERE resumed_at IS NULL RETURNING ${COLUMNS}`,
    [actor],
  )
  if (!row) throw httpError(409, 'Trading is not halted', { kind: 'not_halted' })
  return toHalt(row)
}

/** Whether orders are accepted, and whether they can fill now. */
export async function tradingStatus(pg, { now = new Date() } = {}) {
  const marketOpen = isMarketOpen(now)
  return {
    halt: toHalt(await currentHalt(pg)),
    marketOpen,
    nextOpen: marketOpen ? null : nextSessionOpen(now).toISOString(),
  }
}
