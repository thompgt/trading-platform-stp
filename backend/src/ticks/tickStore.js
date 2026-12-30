import { createDuckdbTickStore } from './duckdbTickStore.js'

const STORES = { duckdb: ({ db }) => createDuckdbTickStore(db) }

/** The values `TICK_STORE` may take. */
export const TICK_STORES = Object.keys(STORES)

export const createTickStore = ({ type = 'duckdb', ...deps }) => STORES[type](deps)
