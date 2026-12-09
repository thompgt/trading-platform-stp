import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import { logger as defaultLogger } from '../lib/logger.js'
import { TOPICS } from './topics.js'

/** Topics a browser may watch. */
export const STREAM_TOPICS = [TOPICS.ORDERS_EVENTS, TOPICS.EXECUTIONS_FILLS, TOPICS.SETTLEMENT_EVENTS, TOPICS.OPS_BREAKS]

/** A client this far behind is dropped rather than buffered without limit. */
const MAX_BUFFERED_BYTES = 1_000_000

/**
 * Fans event-bus traffic out to Server-Sent Events clients.
 *
 * One subscription per topic for the whole process, however many browsers are connected.
 * Subscribing per connection would open a Kafka consumer for every tab, and since they
 * shared one group id, Kafka split each topic's messages *between* the tabs instead of
 * sending every message to each. Here each process joins with its own group id, so every
 * instance sees every event and hands a copy to each of its clients.
 */
export class StreamHub {
  /**
   * @param {object} params
   * @param {object} params.eventBus InMemoryEventBus or KafkaEventBus
   * @param {() => boolean} [params.isDraining] once true, clients are disconnected so the
   *   HTTP server can close instead of waiting on streams that never end
   * @param {number} [params.heartbeatMs] keep-alive comment interval, under proxy idle timeouts
   * @param {object} [params.logger]
   */
  constructor({ eventBus, isDraining = () => false, heartbeatMs = 15_000, logger = defaultLogger }) {
    this.eventBus = eventBus
    this.isDraining = isDraining
    this.heartbeatMs = heartbeatMs
    this.logger = logger
    this.clients = new Set()
    this.groupPrefix = `stp-sse-${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`
    this.subscribing = null
    this.unsubscribers = []
    this.timer = null
    this.lastHeartbeat = Date.now()
  }

  /** Subscribe once, on the first client: an instance nobody is watching consumes nothing. */
  async start() {
    this.subscribing ??= (async () => {
      for (const topic of STREAM_TOPICS) {
        const unsubscribe = await this.eventBus.subscribe(topic, `${this.groupPrefix}-${topic}`, (event) =>
          this.broadcast(topic, event),
        )
        this.unsubscribers.push(unsubscribe)
      }
      // One timer for every client: drain check every second, heartbeat on its own interval.
      this.timer = setInterval(() => this.tick(), 1000)
      this.timer.unref?.()
    })()
    return this.subscribing
  }

  /** Register a response as a stream client. Returns a function that removes it. */
  add(res) {
    this.clients.add(res)
    return () => this.clients.delete(res)
  }

  broadcast(topic, event) {
    const frame = `event: ${topic}\nid: ${event?.id ?? ''}\ndata: ${JSON.stringify(event)}\n\n`
    for (const res of this.clients) this.write(res, frame)
  }

  write(res, frame) {
    if (res.writableLength > MAX_BUFFERED_BYTES) {
      this.logger.warn('dropping a slow event-stream client', { buffered: res.writableLength })
      this.clients.delete(res)
      res.end()
      return
    }
    res.write(frame)
  }

  tick() {
    if (this.isDraining()) {
      this.disconnectAll()
      return
    }
    if (Date.now() - this.lastHeartbeat >= this.heartbeatMs) {
      this.lastHeartbeat = Date.now()
      for (const res of this.clients) this.write(res, ': ping\n\n')
    }
  }

  disconnectAll() {
    for (const res of this.clients) res.end()
    this.clients.clear()
  }

  async close() {
    clearInterval(this.timer)
    this.disconnectAll()
    await Promise.all(this.unsubscribers.map((u) => Promise.resolve(u()).catch(() => {})))
    this.unsubscribers = []
    this.subscribing = null
  }
}
