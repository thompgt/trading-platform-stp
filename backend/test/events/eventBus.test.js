import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createEventBus } from '../../src/events/eventBus.js'
import { TOPICS, createEventEnvelope } from '../../src/events/topics.js'

describe('EventBus & Topics', () => {
  let bus

  beforeEach(() => {
    bus = createEventBus({ type: 'memory' })
  })

  afterEach(async () => {
    await bus.close()
  })

  it('validates and creates standard event envelopes', () => {
    const envelope = createEventEnvelope({
      eventType: 'ORDER_SUBMITTED',
      topic: TOPICS.ORDERS_EVENTS,
      aggregateType: 'order',
      aggregateId: '123e4567-e89b-12d3-a456-426614174000',
      payload: { symbol: 'AAPL', quantity: 100, side: 'BUY' },
    })

    expect(envelope.id).toBeDefined()
    expect(envelope.eventType).toBe('ORDER_SUBMITTED')
    expect(envelope.topic).toBe('orders.events')
    expect(envelope.aggregateType).toBe('order')
    expect(envelope.aggregateId).toBe('123e4567-e89b-12d3-a456-426614174000')
    expect(envelope.payload.symbol).toBe('AAPL')
    expect(envelope.timestamp).toBeDefined()
    expect(envelope.version).toBe(1)
  })

  it('publishes and subscribes to events on InMemoryEventBus', async () => {
    const received = []
    const unsubscribe = await bus.subscribe(TOPICS.ORDERS_EVENTS, 'test-group', (evt) => {
      received.push(evt)
    })

    const event1 = createEventEnvelope({
      eventType: 'ORDER_SUBMITTED',
      topic: TOPICS.ORDERS_EVENTS,
      aggregateType: 'order',
      aggregateId: 'ord-1',
      payload: { symbol: 'MSFT', quantity: 50 },
    })

    await bus.publish(TOPICS.ORDERS_EVENTS, event1, { key: 'ord-1' })

    expect(received.length).toBe(1)
    expect(received[0].aggregateId).toBe('ord-1')
    expect(received[0].payload.symbol).toBe('MSFT')

    // Test unsubscribe
    await unsubscribe()
    await bus.publish(TOPICS.ORDERS_EVENTS, event1)
    expect(received.length).toBe(1) // Still 1, did not receive after unsub
  })

  it('records event history and reports healthy status', async () => {
    const event = createEventEnvelope({
      eventType: 'FILL_CAPTURED',
      topic: TOPICS.EXECUTIONS_FILLS,
      aggregateType: 'execution',
      aggregateId: 'exec-99',
      payload: { symbol: 'AAPL', price: 1500000, quantity: 20 },
    })

    await bus.publish(TOPICS.EXECUTIONS_FILLS, event, { key: 'exec-99' })

    const history = bus.getHistory(TOPICS.EXECUTIONS_FILLS)
    expect(history.length).toBe(1)
    expect(history[0].key).toBe('exec-99')

    const health = await bus.health()
    expect(health.status).toBe('healthy')
    expect(health.type).toBe('memory')
  })
})
