import { TOPICS } from '../events/topics.js'
import { logger as defaultLogger } from '../lib/logger.js'
import { pipelineErrorsTotal, pipelineOutcomesTotal } from '../metrics/registry.js'
import { withSpan } from '../tracing.js'
import { executeOrder } from './executeOrder.js'
import { settleExecution } from './settleExecution.js'

const SWEEP_LIMIT = 1000

/**
 * Carries an accepted order through to settlement with nobody touching it.
 *
 * Postgres is the work queue; events are only wake-ups. An event makes the next step start at
 * once, and a periodic sweep picks up whatever has no event coming: work left by a crash, a
 * message the broker or a handler dropped, orders waiting for the market to open, the price to move or more
 * volume, DAY orders whose session has closed, and trades reaching their settlement date.
 * Both steps lock and re-check their row, so an event and a sweep — or two instances — landing
 * on the same work do it once.
 */
export class StpPipeline {
  constructor({ pg, eventBus, quotes, participation, now, isOpen, sweepMs = 5_000, logger = defaultLogger }) {
    this.pg = pg
    this.eventBus = eventBus
    this.deps = { pg, quotes, participation, now, isOpen }
    this.sweepMs = sweepMs
    this.logger = logger
    this.running = false
    this.timer = null
    this.inFlight = new Set()
    this.unsubscribers = []
  }

  async start() {
    this.running = true
    this._schedule(0)
    this.unsubscribers.push(
      await this.eventBus.subscribe(TOPICS.ORDERS_EVENTS, 'stp-execution', (event) => {
        if (['ORDER_WORKING', 'ORDER_AMENDED'].includes(event.eventType)) return this.track(this.execute(event.aggregateId, event.metadata))
      }),
      await this.eventBus.subscribe(TOPICS.EXECUTIONS_FILLS, 'stp-settlement', (event) => {
        if (event.eventType === 'FILL_CAPTURED') return this.track(this.settle(event.payload.fill.id, event.metadata))
      }),
    )
  }

  _schedule(delay) {
    if (!this.running) return
    this.timer = setTimeout(async () => {
      await this.track(this.sweep())
      this._schedule(this.sweepMs)
    }, delay)
  }

  /** Remember work in progress so `stop` can wait for it to commit. */
  async track(promise) {
    this.inFlight.add(promise)
    try {
      return await promise
    } finally {
      this.inFlight.delete(promise)
    }
  }

  /** Failures are logged and counted, not thrown: the row is unchanged, so a sweep retries it. */
  async _step(stage, id, fn) {
    if (!this.running) return null
    try {
      const result = await fn()
      const outcome = result.outcome ?? result.status.toLowerCase()
      if (!['skipped', 'resting'].includes(outcome)) pipelineOutcomesTotal.inc({ stage, outcome })
      return result
    } catch (err) {
      pipelineErrorsTotal.inc({ stage })
      this.logger.error('pipeline step failed; the next sweep retries it', { err, stage, id })
      return null
    }
  }

  /** With an event's metadata, the step continues that order's trace; a sweep has none to join. */
  _traced(name, attributes, carrier, fn) {
    return carrier?.traceparent ? withSpan(name, { attributes, carrier }, fn) : fn()
  }

  execute(orderId, carrier) {
    return this._step('execution', orderId, () =>
      this._traced('execute order', { 'stp.order_id': orderId }, carrier, () => executeOrder(this.deps, orderId)),
    )
  }

  settle(executionId, carrier) {
    return this._step('settlement', executionId, () =>
      this._traced('settle fill', { 'stp.execution_id': executionId }, carrier, () =>
        settleExecution(this.deps, executionId),
      ),
    )
  }

  async sweep() {
    try {
      const orders = await this.pg.query(
        `SELECT id FROM orders WHERE status IN ('WORKING', 'PARTIALLY_FILLED')
          ORDER BY COALESCE(expires_at <= now(), false) DESC, created_at LIMIT ${SWEEP_LIMIT}`,
      )
      for (const { id } of orders) await this.execute(id)
      const fills = await this.pg.query(
        `SELECT e.id FROM executions e LEFT JOIN settlements s ON s.execution_id = e.id
          WHERE s.execution_id IS NULL
             OR (s.status = 'PENDING' AND s.settle_on <= (now() AT TIME ZONE 'America/New_York')::date)
          ORDER BY e.executed_at, e.created_at LIMIT ${SWEEP_LIMIT}`,
      )
      for (const { id } of fills) await this.settle(id)
    } catch (err) {
      pipelineErrorsTotal.inc({ stage: 'sweep' })
      this.logger.error('pipeline sweep failed', { err })
    }
  }

  async stop() {
    this.running = false
    clearTimeout(this.timer)
    await Promise.allSettled([...this.inFlight])
    await Promise.all(this.unsubscribers.map((u) => Promise.resolve(u()).catch(() => {})))
    this.unsubscribers = []
  }
}
