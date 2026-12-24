import { createEventEnvelope } from '../events/topics.js'
import { traceCarrier } from '../tracing.js'

/**
 * Write an event to the transactional outbox, inside the caller's transaction.
 *
 * The point of the outbox is that the domain change and the event describing it commit
 * together or not at all, so this only ever takes the transaction handle `pg.transaction()`
 * passes to its callback — never the pool. A relay (`events/outboxRelay.js`) publishes the
 * row to the event bus after commit.
 *
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<object[]> }} tx
 *   the transaction handle from `pg.transaction(fn)`
 * @param {object} params
 * @param {string} params.topic event-bus topic (see events/topics.js)
 * @param {string} params.aggregateType domain entity type: 'order', 'execution', 'settlement', 'ops'
 * @param {string} params.aggregateId the entity's id; also the bus partition key, so one
 *   aggregate's events stay in order
 * @param {string} params.eventType e.g. 'ORDER_WORKING', 'FILL_CAPTURED'
 * @param {object} params.payload event body
 * @param {object} [params.metadata] correlation ids and similar
 * @returns {Promise<object>} the stored outbox row
 */
export async function insertOutboxEvent(
  tx,
  { topic, aggregateType, aggregateId, eventType, payload, metadata = {} },
) {
  if (!tx || typeof tx.query !== 'function') {
    throw new Error('insertOutboxEvent needs the transaction handle from pg.transaction()')
  }

  const envelope = createEventEnvelope({
    eventType,
    topic,
    aggregateType,
    aggregateId,
    payload,
    // Lets whoever handles the event continue the trace that caused it.
    metadata: { ...traceCarrier(), ...metadata },
  })

  const rows = await tx.query(
    `INSERT INTO outbox_events (id, aggregate_type, aggregate_id, event_type, topic, payload, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
     RETURNING id, aggregate_type, aggregate_id, event_type, topic, status, created_at`,
    [
      envelope.id,
      envelope.aggregateType,
      envelope.aggregateId,
      envelope.eventType,
      envelope.topic,
      JSON.stringify(envelope),
    ],
  )

  return rows[0]
}
