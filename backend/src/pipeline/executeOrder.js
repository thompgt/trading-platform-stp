import { generateExecutionSchedule } from '../execution/sor.js'
import { simulateVenueExecution } from '../execution/venueSim.js'
import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { transitionOrder } from '../orders/stateMachine.js'
import { ORDER_COLUMNS, toApiOrder, toMicros } from '../orders/orderShape.js'
import { notionalCents, applyRate } from '../posttrade/money.js'
import { BROKER_COMMISSION_RATE } from '../posttrade/realtimeSettlement.js'

const ACTOR = 'venue-sim'

/** Whether a limit order would trade at the current price. Market orders always would. */
export function isMarketable({ side, limitPrice }, marketPrice) {
  if (limitPrice == null) return true
  return side === 'BUY' ? marketPrice <= limitPrice : marketPrice >= limitPrice
}

/**
 * Fill one working order at the simulated venue: every fill, the order's new state and the
 * events describing them commit together.
 *
 * Safe to call any number of times. The order row is locked and re-read here, so an order
 * that is no longer WORKING is left alone.
 *
 * @param {object} deps
 * @param {object} deps.pg
 * @param {(symbol: string) => Promise<number|null>} deps.lastPrice last known market price
 * @param {string} orderId
 * @returns {Promise<{ outcome: 'filled'|'resting'|'cancelled'|'skipped', executionIds: string[] }>}
 */
export async function executeOrder({ pg, lastPrice }, orderId) {
  const none = (outcome) => ({ outcome, executionIds: [] })
  const symbolRow = await pg.one(`SELECT symbol FROM orders WHERE id = $1`, [orderId])
  if (!symbolRow) return none('skipped')
  // DuckDB is another store: read it before taking a row lock, not while holding one.
  const market = await lastPrice(symbolRow.symbol)

  return pg.transaction(async (tx) => {
    const row = await tx.one(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (row?.status !== 'WORKING') return none('skipped')
    const order = toApiOrder(row)

    // With no bars for the symbol, a limit order is priced at its limit, as pre-trade risk did.
    const price = market ?? order.limitPrice
    if (price == null) return none('resting')
    if (!isMarketable(order, price)) {
      if (!['IOC', 'FOK'].includes(order.timeInForce)) return none('resting')
      await transitionOrder(tx, row, 'CANCELLED', {
        actor: ACTOR,
        payload: { reason: `${order.timeInForce} order not marketable`, marketPrice: price },
      })
      return none('cancelled')
    }

    const fills = await simulateVenueExecution(order, generateExecutionSchedule(order), price)
    let current = row
    let filled = 0
    let filledMicros = 0
    for (const [i, fill] of fills.entries()) {
      const priceMicros = toMicros(fill.price)
      const feeCents = applyRate(notionalCents(fill.quantity, fill.price), BROKER_COMMISSION_RATE)
      await tx.query(
        `INSERT INTO executions (id, order_id, venue_exec_id, venue, quantity, price, fee_cents, executed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [fill.id, order.id, fill.venueExecId, fill.venue, fill.quantity, priceMicros, feeCents, fill.executedAt],
      )
      filled += fill.quantity
      filledMicros += fill.quantity * priceMicros
      await tx.query(`UPDATE orders SET filled_quantity = $1, avg_fill_price = $2 WHERE id = $3`, [
        filled,
        Math.round(filledMicros / filled),
        order.id,
      ])
      current = await transitionOrder(tx, current, i === fills.length - 1 ? 'FILLED' : 'PARTIALLY_FILLED', {
        actor: ACTOR,
        payload: { fill: { id: fill.id, venue: fill.venue, quantity: fill.quantity, price: fill.price } },
      })
      await insertOutboxEvent(tx, {
        topic: TOPICS.EXECUTIONS_FILLS,
        aggregateType: 'execution',
        // Keyed by order, so one order's fills stay in sequence on one partition.
        aggregateId: order.id,
        eventType: 'FILL_CAPTURED',
        payload: { fill: { ...fill, feeCents } },
      })
    }
    return { outcome: 'filled', executionIds: fills.map((f) => f.id) }
  })
}
