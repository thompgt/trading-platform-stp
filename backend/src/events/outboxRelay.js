import { logger as defaultLogger } from '../lib/logger.js'
import {
  outboxPendingEvents,
  outboxOldestPendingAgeSeconds,
  outboxFailedEvents,
  outboxPublishedTotal,
} from '../metrics/registry.js'

/**
 * Publishes committed outbox rows to the event bus.
 *
 * Delivery is at-least-once: a row is marked PUBLISHED only after the bus accepted it, so a
 * crash between the two publishes it again on the next sweep, and consumers dedupe on the
 * envelope id. Rows are claimed with `FOR UPDATE SKIP LOCKED`, so several instances can run a
 * relay against the same table without publishing the same row twice concurrently.
 *
 * Ordering: rows are swept oldest first, and the aggregate id is the bus partition key, so
 * one order's events reach consumers in the order they were committed — unless a publish
 * fails and is retried after a later row for the same order, which is why consumers must
 * treat `orders.version` (not arrival order) as the truth.
 */
export class OutboxRelay {
  /**
   * @param {object} params
   * @param {object} params.pg the platform Postgres handle (db/postgres.js)
   * @param {object} params.eventBus InMemoryEventBus or KafkaEventBus
   * @param {number} [params.intervalMs] pause between sweeps
   * @param {number} [params.batchSize] most rows claimed per sweep
   * @param {number} [params.maxRetries] publish attempts before a row is marked FAILED
   * @param {number} [params.publishTimeoutMs] longest one publish may take before it counts
   *   as a failed attempt. A broker that accepts the connection but never answers would
   *   otherwise hold the sweep — and its row locks — open indefinitely.
   * @param {object} [params.logger]
   */
  constructor({
    pg,
    eventBus,
    intervalMs = 500,
    batchSize = 50,
    maxRetries = 5,
    publishTimeoutMs = 10_000,
    logger = defaultLogger,
  }) {
    this.publishTimeoutMs = publishTimeoutMs
    this.pg = pg
    this.eventBus = eventBus
    this.intervalMs = intervalMs
    this.batchSize = batchSize
    this.maxRetries = maxRetries
    this.logger = logger
    this.isRunning = false
    this.timer = null
    this.inFlight = null
  }

  start() {
    if (this.isRunning) return
    this.isRunning = true
    this._scheduleNext()
    this.logger.info('outbox relay started', {
      intervalMs: this.intervalMs,
      batchSize: this.batchSize,
    })
  }

  _scheduleNext() {
    if (!this.isRunning) return
    this.timer = setTimeout(async () => {
      this.inFlight = this._tick()
      await this.inFlight
      this.inFlight = null
      this._scheduleNext()
    }, this.intervalMs)
  }

  async _tick() {
    try {
      await this.sweep()
      await this.observe()
    } catch (err) {
      this.logger.error('outbox relay sweep failed', { err })
    }
  }

  /**
   * Claim and publish one batch of pending rows.
   * @returns {Promise<number>} rows published
   */
  async sweep() {
    return this.pg.transaction(async (tx) => {
      const rows = await tx.query(
        `SELECT id, aggregate_id, topic, payload, retry_count
           FROM outbox_events
          WHERE status = 'PENDING'
          ORDER BY created_at ASC
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [this.batchSize],
      )

      let published = 0
      for (const row of rows) {
        try {
          const envelope = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload
          await withTimeout(
            this.eventBus.publish(row.topic, envelope, { key: row.aggregate_id }),
            this.publishTimeoutMs,
          )
          await tx.query(
            `UPDATE outbox_events SET status = 'PUBLISHED', published_at = now() WHERE id = $1`,
            [row.id],
          )
          outboxPublishedTotal.inc({ topic: row.topic })
          published++
        } catch (err) {
          const retries = row.retry_count + 1
          const status = retries >= this.maxRetries ? 'FAILED' : 'PENDING'
          await tx.query(
            `UPDATE outbox_events SET status = $1, retry_count = $2, last_error = $3 WHERE id = $4`,
            [status, retries, String(err.message).slice(0, 1000), row.id],
          )
          this.logger.warn('outbox event not published', {
            id: row.id,
            topic: row.topic,
            retries,
            status,
            error: err.message,
          })
        }
      }
      return published
    })
  }

  /** Refresh the backlog gauges. Both counts read a partial index, not the whole table. */
  async observe() {
    const row = await this.pg.one(
      `SELECT
         (SELECT count(*) FROM outbox_events WHERE status = 'PENDING')::int AS pending,
         (SELECT count(*) FROM outbox_events WHERE status = 'FAILED')::int AS failed,
         COALESCE(EXTRACT(EPOCH FROM now() - (
           SELECT min(created_at) FROM outbox_events WHERE status = 'PENDING'
         )), 0)::float8 AS oldest_age_seconds`,
    )
    outboxPendingEvents.set(row.pending)
    outboxFailedEvents.set(row.failed)
    outboxOldestPendingAgeSeconds.set(row.oldest_age_seconds)
    return row
  }

  /** Stop sweeping, and wait for a sweep already running so its transaction can commit. */
  async stop() {
    this.isRunning = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.inFlight) await this.inFlight
    this.logger.info('outbox relay stopped')
  }
}

/** Reject if `promise` has not settled within `ms`. */
function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`publish timed out after ${ms}ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
