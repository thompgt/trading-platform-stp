import { tickStoreDuration } from '../metrics/registry.js'
import { createDuckdbTickStore } from './duckdbTickStore.js'

const STORES = { duckdb: ({ db }) => createDuckdbTickStore(db) }

/** The values `TICK_STORE` may take. */
export const TICK_STORES = Object.keys(STORES)

const TIMED = ['appendQuotes', 'appendFills', 'costReport']

/** The configured tick store, with its reads and writes timed whichever one it is. */
export function createTickStore({ type = 'duckdb', ...deps }) {
  const store = STORES[type](deps)
  const timed = TIMED.map((operation) => [
    operation,
    async (...args) => {
      const end = tickStoreDuration.startTimer({ store: type, operation })
      try {
        return await store[operation](...args)
      } finally {
        end()
      }
    },
  ])
  return { ...store, ...Object.fromEntries(timed) }
}
