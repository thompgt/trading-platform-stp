import { z } from 'zod'

/** Canonical Kafka / EventBus topic names */
export const TOPICS = {
  ORDERS_EVENTS: 'orders.events',
  EXECUTIONS_FILLS: 'executions.fills',
  SETTLEMENT_EVENTS: 'settlement.events',
  OPS_BREAKS: 'ops.breaks',
}

/** Standard event envelope schema */
export const EventEnvelopeSchema = z.object({
  id: z.string().uuid(),
  eventType: z.string().min(1),
  topic: z.string().min(1),
  aggregateType: z.string().min(1),
  aggregateId: z.string().min(1),
  timestamp: z.string().datetime(),
  version: z.number().int().positive().default(1),
  payload: z.record(z.unknown()),
  metadata: z.record(z.unknown()).optional().default({}),
})

/**
 * Creates a validated event envelope.
 * @param {object} params
 * @param {string} params.eventType
 * @param {string} params.topic
 * @param {string} params.aggregateType
 * @param {string} params.aggregateId
 * @param {object} params.payload
 * @param {object} [params.metadata]
 * @returns {object} Validated event envelope
 */
export function createEventEnvelope({
  eventType,
  topic,
  aggregateType,
  aggregateId,
  payload,
  metadata = {},
}) {
  return EventEnvelopeSchema.parse({
    id: crypto.randomUUID(),
    eventType,
    topic,
    aggregateType,
    aggregateId,
    timestamp: new Date().toISOString(),
    version: 1,
    payload,
    metadata,
  })
}
