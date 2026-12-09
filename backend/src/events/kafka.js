import { Kafka, logLevel } from 'kafkajs'
import { logger as defaultLogger } from '../lib/logger.js'

let kafkaClient = null
let kafkaProducer = null

/**
 * Get or initialize the singleton Kafka client.
 * @param {object} [options]
 * @param {string[]} [options.brokers]
 * @param {string} [options.clientId]
 * @param {object} [options.logger]
 */
export function getKafkaClient({
  brokers = (process.env.KAFKA_BROKERS || 'localhost:9092').split(','),
  clientId = process.env.KAFKA_CLIENT_ID || 'stp-platform-backend',
  logger = defaultLogger,
} = {}) {
  if (!kafkaClient) {
    kafkaClient = new Kafka({
      clientId,
      brokers,
      logLevel: logLevel.NOTHING,
      retry: {
        initialRetryTime: 300,
        retries: 8,
      },
    })
    logger.info('kafka client initialized', { brokers, clientId })
  }
  return kafkaClient
}

/**
 * Connect and return a singleton Kafka Producer.
 */
export async function getKafkaProducer(options = {}) {
  if (!kafkaProducer) {
    const kafka = getKafkaClient(options)
    kafkaProducer = kafka.producer({
      allowAutoTopicCreation: true,
      idempotent: true,
    })
    await kafkaProducer.connect()
  }
  return kafkaProducer
}

/**
 * Disconnect producer and reset client (for shutdown and testing).
 */
export async function disconnectKafka() {
  if (kafkaProducer) {
    await kafkaProducer.disconnect().catch(() => {})
    kafkaProducer = null
  }
  kafkaClient = null
}
