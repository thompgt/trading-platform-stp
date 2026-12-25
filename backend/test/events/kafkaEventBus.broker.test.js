/**
 * KafkaEventBus against a real broker.
 *
 * kafkajs has had no release since 2023 while brokers have since removed old protocol
 * versions, and only a real broker can show the two still understand each other. Runs when
 * `TEST_KAFKA_BROKERS` lists one (e.g. `localhost:19092` for the compose stack) and is
 * skipped otherwise. Its topic and consumer groups have
 * random names and are deleted afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes } from 'node:crypto'
import { KafkaEventBus } from '../../src/events/eventBus.js'
import { getKafkaClient } from '../../src/events/kafka.js'
import { createEventEnvelope } from '../../src/events/topics.js'

const brokers = process.env.TEST_KAFKA_BROKERS?.split(',').map((b) => b.trim())
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

describe.skipIf(!brokers)('KafkaEventBus on a real broker', () => {
  const suffix = randomBytes(6).toString('hex')
  const topic = `stp-test.${suffix}`
  const groupId = (name) => `stp-test-${suffix}-${name}`
  let bus

  async function withAdmin(work) {
    const admin = getKafkaClient({ brokers, logger: quiet }).admin()
    await admin.connect()
    try {
      return await work(admin)
    } finally {
      await admin.disconnect()
    }
  }

  const event = (aggregateId, n) =>
    createEventEnvelope({ eventType: 'ORDER_SUBMITTED', topic, aggregateType: 'order', aggregateId, payload: { n } })

  beforeAll(async () => {
    bus = new KafkaEventBus({ brokers, clientId: `stp-test-${suffix}`, logger: quiet })
    await bus.ensureTopics([topic])
  }, 30_000)

  afterAll(async () => {
    if (!bus) return
    await withAdmin(async (admin) => {
      await admin.deleteGroups(['a', 'b'].map(groupId))
      await admin.deleteTopics({ topics: [topic] })
    })
    await bus.close()
  }, 30_000)

  it('creates a missing topic with its partitions, and leaves an existing one alone', async () => {
    await bus.ensureTopics([topic], { partitions: 5 })
    const { topics } = await withAdmin((admin) => admin.fetchTopicMetadata({ topics: [topic] }))
    expect(topics[0].partitions).toHaveLength(3)
  }, 30_000)

  it('delivers each event once to every group, in order within an aggregate', async () => {
    const received = { a: [], b: [] }
    const unsubscribers = []
    for (const group of ['a', 'b']) {
      unsubscribers.push(await bus.subscribe(topic, groupId(group), (evt, meta) => {
        received[group].push({ evt, meta })
      }))
    }
    // A new group reads from the latest offset once it is assigned, so publish probes until
    // both groups are listening, then send the events that are checked.
    await expect.poll(async () => {
      for (let i = 0; i < 6; i++) await bus.publish(topic, event(`probe-${i}`, i))
      return received.a.length > 0 && received.b.length > 0
    }, { timeout: 20_000, interval: 500 }).toBe(true)

    const sent = []
    for (let n = 0; n < 12; n++) {
      const evt = event(`order-${n % 3}`, n)
      sent.push(evt)
      await bus.publish(topic, evt, { key: evt.aggregateId })
    }

    for (const group of ['a', 'b']) {
      const mine = () => received[group].map(({ evt }) => evt).filter((e) => e.aggregateId.startsWith('order-'))
      await expect.poll(() => mine().length, { timeout: 20_000 }).toBe(sent.length)
      for (const id of ['order-0', 'order-1', 'order-2']) {
        expect(mine().filter((e) => e.aggregateId === id)).toEqual(sent.filter((e) => e.aggregateId === id))
      }
    }
    for (const unsubscribe of unsubscribers) await unsubscribe()
  }, 60_000)

  it('does not create a topic nobody declared', async () => {
    const undeclared = `${topic}.undeclared`
    const publish = bus.publish(undeclared, event('order-1', 1))
    // kafkajs retries for a long time before giving up; what matters is the broker's answer.
    await Promise.race([publish.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3000))])
    publish.catch(() => {})
    expect(await withAdmin((admin) => admin.listTopics())).not.toContain(undeclared)
  }, 30_000)
})
