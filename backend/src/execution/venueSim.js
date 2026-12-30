import { randomUUID } from 'node:crypto'
import { fillPrice, quoteAt } from './quoteModel.js'
import { routeChildOrder } from './sor.js'
import { TOPICS, createEventEnvelope } from '../events/topics.js'
import { seededRandom } from '../lib/seededRandom.js'

/**
 * Fill child orders against simulated venues. Paper trading only: nothing leaves the process.
 *
 * A buy fills from the ask and a sell from the bid, moved against the order by its size
 * (quoteModel.js). A limit order never fills through its limit — a buy at or below it, a sell at
 * or above it — so one resting at the market price can fill inside the spread.
 *
 * Deterministic: the quote depends on the symbol, bar and time and the venue on the order id, so
 * the same order replayed at the same time fills the same way.
 *
 * @param {object} order parent order: { id, clientOrderId, symbol, side, orderType?, limitPrice? }
 * @param {object[]} childSlices from generateExecutionSchedule
 * @param {object} market what quoteModel.js prices from: { price, barTs?, assetClass?, volatility?, adv? }
 * @param {object} [options]
 * @param {object} [options.eventBus] publishes a FILL_CAPTURED event per fill when given
 * @param {number} [options.filledBefore] quantity the order had already traded, which moved the price
 * @param {() => number} [options.random] picks the venue, uniform [0, 1); defaults to one seeded by order id
 * @param {() => Date} [options.now]
 * @returns {Promise<object[]>} one fill per slice
 */
export async function simulateVenueExecution(
  order,
  childSlices,
  market,
  { eventBus = null, filledBefore = 0, random = seededRandom(order.id), now = () => new Date() } = {},
) {
  const fills = []
  let traded = filledBefore

  for (const slice of childSlices) {
    const id = randomUUID()

    const executedAt = now()
    const quote = quoteAt({ ...market, symbol: order.symbol }, executedAt)
    let price = fillPrice(market, quote, { side: order.side, quantity: slice.quantity, filledBefore: traded, algo: slice.algo })
    traded += slice.quantity
    if (order.limitPrice != null) {
      price = order.side === 'BUY' ? Math.min(price, order.limitPrice) : Math.max(price, order.limitPrice)
    }

    const venue = routeChildOrder(random)
    const fill = {
      id,
      orderId: order.id,
      clientOrderId: order.clientOrderId,
      accountId: order.accountId,
      venue: venue.id,
      // Unique per venue by construction, which is what executions' unique key requires.
      venueExecId: `VEX-${venue.id}-${id}`,
      symbol: order.symbol,
      side: order.side,
      quantity: slice.quantity,
      price,
      bid: quote.bid,
      ask: quote.ask,
      quoteSource: quote.source,
      executedAt: executedAt.toISOString(),
      algo: slice.algo,
      sliceIndex: slice.sliceIndex,
      totalSlices: slice.totalSlices,
    }
    fills.push(fill)

    if (eventBus) {
      await eventBus.publish(
        TOPICS.EXECUTIONS_FILLS,
        createEventEnvelope({
          eventType: 'FILL_CAPTURED',
          topic: TOPICS.EXECUTIONS_FILLS,
          aggregateType: 'execution',
          aggregateId: id,
          payload: { fill },
        }),
        { key: order.id },
      )
    }
  }

  return fills
}
