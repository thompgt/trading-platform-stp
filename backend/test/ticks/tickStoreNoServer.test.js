import { expect, it } from 'vitest'
import { createQuestdbTickStore } from '../../src/ticks/questdbTickStore.js'

it('a QuestDB tick store with no server fails instead of waiting or crashing', async () => {
  const store = createQuestdbTickStore({ url: 'postgres://u:p@127.0.0.1:1/qdb', logger: { warn() {} } })
  await expect(store.appendFills([{ executionId: 'a', orderId: 'o', symbol: 'AAPL', side: 'BUY', quantity: 1, price: 1, ts: new Date() }])).rejects.toThrow()
  await expect(store.costReport()).rejects.toThrow()
  expect(await store.health()).toMatchObject({ status: 'unhealthy', type: 'questdb' })
  await store.close()
})
