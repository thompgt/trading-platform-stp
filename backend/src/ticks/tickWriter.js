import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { TOPICS } from '../events/topics.js'
import { logger as defaultLogger } from '../lib/logger.js'
import { fromMicros } from '../orders/orderShape.js'

const PAGE = 1000

const FILLS = `
  SELECT e.id, e.order_id, o.symbol, o.side, e.quantity, e.price, o.arrival_mid, e.executed_at,
         e.quote_bid, e.quote_ask, e.quote_source, e.bar_vwap, e.created_at::text AS created_at
    FROM executions e JOIN orders o ON o.id = e.order_id`

/**
 * Copies fills, and the quote each traded against, from Postgres to the tick store.
 *
 * As in the pipeline, events are only wake-ups. Each one copies its fill at once, and a catch-up
 * pass at startup and every minute after copies whatever has no event coming: everything from
 * before the store existed, and anything lost to a crash, a broker or a store that was down.
 * Copying a fill twice stores it once.
 *
 * Nothing waits for it. A failure here is logged and retried, and orders carry on.
 */
export class TickWriter {
  /**
   * @param {object} deps
   * @param {object} deps.pg
   * @param {object} deps.eventBus
   * @param {object} deps.store see duckdbTickStore.js
   * @param {number} [deps.catchUpMs] pause between catch-up passes
   * @param {number} [deps.overlapMs] how far back each pass looks past the start of the last one:
   *   longer than any transaction that records a fill, which only becomes visible when it commits
   */
  constructor({ pg, eventBus, store, catchUpMs = 60_000, overlapMs = 300_000, logger = defaultLogger }) {
    Object.assign(this, { pg, eventBus, store, catchUpMs, overlapMs, logger })
    // Its own group: every process keeps its own store, so each needs every fill.
    this.groupId = `stp-ticks-${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`
    this.running = false
    this.timer = null
    this.since = null
    this.inFlight = new Set()
    this.unsubscribe = null
  }

  async start() {
    this.running = true
    this._schedule(0)
    const unsubscribe = await this.eventBus.subscribe(TOPICS.EXECUTIONS_FILLS, this.groupId, (event) => {
      if (event.eventType === 'FILL_CAPTURED') return this._attempt(() => this.copyFill(event.payload.fill.id))
    })
    if (this.running) this.unsubscribe = unsubscribe
    else await unsubscribe()
  }

  _schedule(delay) {
    if (!this.running) return
    this.timer = setTimeout(async () => {
      await this._attempt(() => this.catchUp())
      this._schedule(this.catchUpMs)
    }, delay)
  }

  /** Run one step, remembered so `stop` can wait for it. The next catch-up repeats what fails. */
  async _attempt(fn) {
    if (!this.running) return
    const work = fn().catch((err) => this.logger.error('tick store not updated; the next catch-up retries it', { err }))
    this.inFlight.add(work)
    await work
    this.inFlight.delete(work)
  }

  async copyFill(executionId) {
    await this._store(await this.pg.query(`${FILLS} WHERE e.id = $1`, [executionId]))
  }

  /** Copy every fill recorded since the last pass that finished, or all of them the first time. */
  async catchUp() {
    const { now } = await this.pg.one('SELECT now() AS now')
    let after = [this.since?.toISOString() ?? '-infinity', '00000000-0000-0000-0000-000000000000']
    for (;;) {
      const rows = await this.pg.query(
        `${FILLS} WHERE (e.created_at, e.id) > ($1::timestamptz, $2::uuid) ORDER BY e.created_at, e.id LIMIT ${PAGE}`, after,
      )
      await this._store(rows)
      if (rows.length < PAGE) break
      after = [rows.at(-1).created_at, rows.at(-1).id]
    }
    this.since = new Date(now.getTime() - this.overlapMs)
  }

  async _store(rows) {
    // Quotes first, so a report never sees a fill whose quote is still on its way.
    await this.store.appendQuotes(rows.filter((r) => r.quote_bid != null).map((r) => ({
      symbol: r.symbol, ts: r.executed_at, bid: fromMicros(r.quote_bid), ask: fromMicros(r.quote_ask), source: r.quote_source,
    })))
    await this.store.appendFills(rows.map((r) => ({
      executionId: r.id, orderId: r.order_id, symbol: r.symbol, side: r.side, quantity: Number(r.quantity),
      price: fromMicros(r.price), arrivalPrice: fromMicros(r.arrival_mid), ts: r.executed_at,
      vwap: fromMicros(r.bar_vwap),
    })))
  }

  async stop() {
    this.running = false
    clearTimeout(this.timer)
    await Promise.allSettled([...this.inFlight])
    await this.unsubscribe?.()
    this.unsubscribe = null
  }
}
