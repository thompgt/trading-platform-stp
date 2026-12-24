import { randomUUID } from 'node:crypto'
import { selectOptimalVenue } from './sor.js'
import { TOPICS, createEventEnvelope } from '../events/topics.js'
import { seededRandom } from '../lib/seededRandom.js'

/** Fills land within ±0.05% of the benchmark. */
const PRICE_BAND = 0.001

/**
 * Fill child orders against simulated venues. Paper trading only: nothing leaves the process.
 *
 * Deterministic per order: prices come from a generator seeded with the order id, so the same
 * order and schedule fill at the same prices on every run. A limit order never fills through
 * its limit — a buy at or below it, a sell at or above it.
 *
 * @param {object} order parent order: { id, clientOrderId, symbol, side, orderType?, limitPrice? }
 * @param {object[]} childSlices from generateExecutionSchedule
 * @param {number} benchmarkPrice reference price in dollars
 * @param {object} [options]
 * @param {object} [options.eventBus] publishes a FILL_CAPTURED event per fill when given
 * @param {() => number} [options.random] uniform [0, 1); defaults to one seeded by order id
 * @param {() => Date} [options.now]
 * @returns {Promise<object[]>} one fill per slice
 */
export async function simulateVenueExecution(
  order,
  childSlices,
  benchmarkPrice,
  { eventBus = null, random = seededRandom(order.id), now = () => new Date() } = {},
) {
  const fills = []

  for (const slice of childSlices) {
    const { selectedVenue } = selectOptimalVenue(slice, benchmarkPrice)
    const id = randomUUID()

    let price = Math.max(0.01, Number((benchmarkPrice * (1 + (random() - 0.5) * PRICE_BAND)).toFixed(2)))
    if (order.limitPrice != null) {
      price = order.side === 'BUY' ? Math.min(price, order.limitPrice) : Math.max(price, order.limitPrice)
    }

    const fill = {
      id,
      orderId: order.id,
      clientOrderId: order.clientOrderId,
      accountId: order.accountId,
      venue: selectedVenue.id,
      // Unique per venue by construction, which is what executions' unique key requires.
      venueExecId: `VEX-${selectedVenue.id}-${id}`,
      symbol: order.symbol,
      side: order.side,
      quantity: slice.quantity,
      price,
      executedAt: now().toISOString(),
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
