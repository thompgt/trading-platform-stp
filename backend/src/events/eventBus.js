import EventEmitter from 'node:events'
import { getKafkaProducer, getKafkaClient, disconnectKafka } from './kafka.js'
import { logger as defaultLogger } from '../lib/logger.js'

/**
 * In-Memory Event Bus implementation for local testing and decoupled dev runs.
 */
export class InMemoryEventBus {
  constructor({ logger = defaultLogger } = {}) {
    this.emitter = new EventEmitter()
    this.emitter.setMaxListeners(100)
    this.logger = logger
    this.history = []
  }

  async publish(topic, event, { key = null } = {}) {
    const record = { topic, event, key, timestamp: new Date().toISOString() }
    this.history.push(record)
    this.emitter.emit(topic, event)
    return record
  }

  async subscribe(topic, groupId, handler) {
    const listener = async (event) => {
      try {
        await handler(event)
      } catch (err) {
        this.logger.error('event bus subscriber failed', { err, topic, groupId })
      }
    }
    this.emitter.on(topic, listener)
    return () => this.emitter.off(topic, listener)
  }

  getHistory(topic = null) {
    return topic ? this.history.filter((h) => h.topic === topic) : [...this.history]
  }

  clearHistory() {
    this.history = []
  }

  /** Topics need no setup in memory; present so callers can treat both buses alike. */
  async ensureTopics() {}

  async close() {
    this.emitter.removeAllListeners()
    this.history = []
  }

  async health() {
    return { status: 'healthy', type: 'memory', subscriberCount: this.emitter.eventNames().length }
  }
}

/**
 * Kafka Event Bus implementation using kafkajs.
 */
export class KafkaEventBus {
  constructor({ brokers, clientId, logger = defaultLogger } = {}) {
    this.brokers = brokers
    this.clientId = clientId
    this.logger = logger
    this.consumers = []
    this.producer = null
  }

  async _getProducer() {
    if (!this.producer) {
      this.producer = await getKafkaProducer({ brokers: this.brokers, clientId: this.clientId, logger: this.logger })
    }
    return this.producer
  }

  async publish(topic, event, { key = null } = {}) {
    const producer = await this._getProducer()
    const message = {
      key: key ? String(key) : (event.aggregateId ? String(event.aggregateId) : null),
      value: JSON.stringify(event),
      headers: {
        eventType: event.eventType || 'UNKNOWN',
        timestamp: event.timestamp || new Date().toISOString(),
      },
    }
    await producer.send({
      topic,
      messages: [message],
    })
    return { topic, key: message.key, event }
  }

  /**
   * Create the platform's topics if they do not exist. The broker in docker-compose.yml (like
   * most production ones) has topic auto-creation off, and a producer writing to a missing
   * topic does not fail at once — it keeps retrying for metadata that never arrives. Creating
   * them up front makes the first publish behave like every other one. Idempotent: existing
   * topics are left as they are.
   *
   * @param {string[]} topics
   * @param {object} [options]
   * @param {number} [options.partitions] partitions per new topic; the aggregate id is the
   *   key, so one order's events stay on one partition and in order
   */
  async ensureTopics(topics, { partitions = 3 } = {}) {
    const admin = getKafkaClient({ brokers: this.brokers, clientId: this.clientId, logger: this.logger }).admin()
    await admin.connect()
    try {
      const existing = new Set(await admin.listTopics())
      const missing = topics.filter((t) => !existing.has(t))
      if (missing.length > 0) {
        await admin.createTopics({
          topics: missing.map((topic) => ({ topic, numPartitions: partitions, replicationFactor: 1 })),
          waitForLeaders: true,
        })
        this.logger.info('kafka topics created', { topics: missing })
      }
    } finally {
      await admin.disconnect().catch(() => {})
    }
  }

  async subscribe(topic, groupId, handler) {
    const kafka = getKafkaClient({ brokers: this.brokers, clientId: this.clientId, logger: this.logger })
    const consumer = kafka.consumer({ groupId })
    await consumer.connect()
    await consumer.subscribe({ topic, fromBeginning: false })

    await consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        try {
          const valueStr = message.value?.toString()
          if (!valueStr) return
          const event = JSON.parse(valueStr)
          await handler(event, { topic, partition, offset: message.offset })
        } catch (err) {
          this.logger.error('kafka message handler failed', { err, topic, partition, offset: message.offset })
        }
      },
    })

    this.consumers.push(consumer)
    return async () => {
      await consumer.disconnect().catch(() => {})
    }
  }

  async close() {
    for (const consumer of this.consumers) {
      await consumer.disconnect().catch(() => {})
    }
    this.consumers = []
    await disconnectKafka()
    this.producer = null
  }

  async health() {
    try {
      await this._getProducer()
      return { status: 'healthy', type: 'kafka' }
    } catch (err) {
      return { status: 'unhealthy', type: 'kafka', error: err.message }
    }
  }
}

/**
 * Singleton / factory for the event bus.
 */
let defaultBus = null

export function createEventBus({ type = process.env.EVENT_BUS_TYPE || 'memory', ...opts } = {}) {
  if (type === 'kafka') {
    return new KafkaEventBus(opts)
  }
  return new InMemoryEventBus(opts)
}

export function getEventBus(opts = {}) {
  if (!defaultBus) {
    defaultBus = createEventBus(opts)
  }
  return defaultBus
}

export function _setEventBusForTesting(fakeBus) {
  defaultBus = fakeBus
}
