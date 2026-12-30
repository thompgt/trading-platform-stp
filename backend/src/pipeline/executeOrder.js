import { generateExecutionSchedule } from '../execution/sor.js'
import { simulateVenueExecution } from '../execution/venueSim.js'
import { marketOf } from '../instruments/quotes.js'
import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { seededRandom } from '../lib/seededRandom.js'
import { transitionOrder } from '../orders/stateMachine.js'
import { ORDER_COLUMNS, toApiOrder, toMicros } from '../orders/orderShape.js'
import { isMarketOpen, isStalePrice, marketDate } from '../posttrade/calendar.js'
import { fillFees } from '../posttrade/fees.js'
import { valueCents } from '../posttrade/money.js'

const ACTOR = 'venue-sim'
const OPEN = ['WORKING', 'PARTIALLY_FILLED']

/** The most of a bar's volume that fills may take between them: more would move a real market. */
export const DEFAULT_PARTICIPATION = 0.1

/** Whether a limit order would trade at the current price. Market orders always would. */
export function isMarketable({ side, limitPrice }, marketPrice) {
  if (limitPrice == null) return true
  return side === 'BUY' ? marketPrice <= limitPrice : marketPrice >= limitPrice
}

/**
 * Work one open order at the simulated venue: fill as much as the market bar's volume allows,
 * or expire it if its time is up. Every fill, the order's new state and the events describing
 * them commit together.
 *
 * Nothing fills while the instrument's market is closed or on a price that is out of date.
 * What cannot fill now rests until a new bar brings more volume; an IOC order's remainder is
 * cancelled instead, and a FOK order fills completely or not at all.
 *
 * Safe to call any number of times. The order row is locked and re-read here, so an order
 * that is no longer open is left alone.
 *
 * @param {object} deps
 * @param {object} deps.pg
 * @param {{ get: (symbols: string[]) => Promise<Map<string, object>> }} deps.quotes
 * @param {number} [deps.participation] share of a bar's volume that may be filled
 * @param {() => Date} [deps.now]
 * @param {(now: Date, assetClass: string) => boolean} [deps.isOpen] whether the market is open
 * @param {string} orderId
 * @returns {Promise<{ outcome: 'filled'|'partial'|'resting'|'cancelled'|'expired'|'skipped', executionIds: string[] }>}
 */
export async function executeOrder(
  { pg, quotes, participation = DEFAULT_PARTICIPATION, now = () => new Date(), isOpen = isMarketOpen },
  orderId,
) {
  const none = (outcome) => ({ outcome, executionIds: [] })
  const symbolRow = await pg.one(`SELECT symbol FROM orders WHERE id = $1`, [orderId])
  if (!symbolRow) return none('skipped')
  const { symbol } = symbolRow
  // DuckDB is another store: read it before taking a row lock, not while holding one.
  const quote = (await quotes.get([symbol], { statsFor: symbol })).get(symbol)

  return pg.transaction(async (tx) => {
    const row = await tx.one(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (!OPEN.includes(row?.status)) return none('skipped')
    const order = toApiOrder(row)
    const end = async (from, status, outcome, reason) => {
      await transitionOrder(tx, from, status, { actor: ACTOR, payload: { reason } })
      return outcome
    }

    const contractOver = quote?.instrument.expiresOn && quote.instrument.expiresOn < marketDate(now())
    if (contractOver || (row.expires_at && row.expires_at <= now())) {
      return none(await end(row, 'EXPIRED', 'expired', contractOver ? 'The contract has expired' : 'DAY order not filled by the close'))
    }
    const immediate = ['IOC', 'FOK'].includes(order.timeInForce)
    const wait = async (reason) => none(immediate ? await end(row, 'CANCELLED', 'cancelled', reason) : 'resting')
    if (quote?.price == null) return none('resting')
    if (!isOpen(now(), quote.instrument.assetClass)) return wait(`The market is closed, so an ${order.timeInForce} order cannot trade`)
    if (quote.asOf && isStalePrice(quote.asOf, now())) return wait('The latest price is too old to trade on')
    if (!isMarketable(order, quote.price)) return wait(`${order.timeInForce} order not marketable`)

    const wanted = order.quantity - order.filledQuantity
    const available = await liquidity(tx, symbol, quote, participation)
    if (available === 0 || (order.timeInForce === 'FOK' && available < wanted)) {
      return wait(`Only ${available} available in the market`)
    }

    const quantity = Math.min(wanted, available)
    const slices = generateExecutionSchedule({ ...order, quantity })
    // A later pass over the same order draws different venues from the first.
    const random = seededRandom(order.filledQuantity === 0 ? order.id : `${order.id}:${order.filledQuantity}`)
    const fills = await simulateVenueExecution(order, slices, marketOf(quote), { filledBefore: order.filledQuantity, random, now })

    const { multiplier, assetClass } = quote.instrument
    const earlier = await tx.query(`SELECT quantity, price FROM executions WHERE order_id = $1`, [order.id])
    let filled = order.filledQuantity
    let filledMicros = earlier.reduce((sum, e) => sum + Number(e.quantity) * Number(e.price), 0)
    const prior = {
      qty: filled,
      grossCents: earlier.reduce((sum, e) => sum + valueCents(Number(e.quantity), Number(e.price) / 1e6, multiplier), 0),
    }
    let current = row
    for (const fill of fills) {
      const priceMicros = toMicros(fill.price)
      const grossCents = valueCents(fill.quantity, fill.price, multiplier)
      const fees = fillFees({ side: order.side, qty: fill.quantity, grossCents, assetClass }, prior)
      prior.qty += fill.quantity
      prior.grossCents += grossCents
      await tx.query(
        `INSERT INTO executions (id, order_id, venue_exec_id, venue, quantity, price, fee_cents, regulatory_cents, bar_ts, executed_at,
                                 quote_bid, quote_ask, quote_source, bar_vwap)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          fill.id, order.id, fill.venueExecId, fill.venue, fill.quantity, priceMicros, fees.totalCents, fees.regulatoryCents,
          quote.barTs, fill.executedAt, toMicros(fill.bid), toMicros(fill.ask), fill.quoteSource,
          toMicros(quote.vwap),
        ],
      )
      filled += fill.quantity
      filledMicros += fill.quantity * priceMicros
      await tx.query(`UPDATE orders SET filled_quantity = $1, avg_fill_price = $2 WHERE id = $3`, [
        filled,
        Math.round(filledMicros / filled),
        order.id,
      ])
      current = await transitionOrder(tx, current, filled === order.quantity ? 'FILLED' : 'PARTIALLY_FILLED', {
        actor: ACTOR,
        payload: { fill: { id: fill.id, venue: fill.venue, quantity: fill.quantity, price: fill.price } },
      })
      await insertOutboxEvent(tx, {
        topic: TOPICS.EXECUTIONS_FILLS,
        aggregateType: 'execution',
        // Keyed by order, so one order's fills stay in sequence on one partition.
        aggregateId: order.id,
        eventType: 'FILL_CAPTURED',
        payload: { fill: { ...fill, feeCents: fees.totalCents } },
      })
    }
    if (filled < order.quantity && immediate) {
      await end(current, 'CANCELLED', 'cancelled', `${order.timeInForce} remainder: only ${available} available in the market`)
    }
    return { outcome: filled === order.quantity ? 'filled' : 'partial', executionIds: fills.map((f) => f.id) }
  })
}

/** Units of the current bar's volume still open to fills, by any account. */
async function liquidity(tx, symbol, { volume, barTs }, participation) {
  if (volume == null || barTs == null) return Infinity
  // One fill at a time per symbol, or two orders could each take the same volume.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [symbol])
  const { used } = await tx.one(
    `SELECT COALESCE(sum(e.quantity), 0) AS used
       FROM executions e JOIN orders o ON o.id = e.order_id WHERE o.symbol = $1 AND e.bar_ts = $2`,
    [symbol, barTs],
  )
  return Math.max(0, Math.floor(volume * participation) - Number(used))
}
