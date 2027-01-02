/**
 * Real-Postgres test harness.
 *
 * The order domain's SQL can only be checked against a real database: a mocked client will
 * happily accept a column that does not exist. These suites run when `TEST_DATABASE_URL`
 * points at a Postgres on this machine the tests may create databases on, which `npm run test:db`
 * arranges, and are skipped otherwise. CI runs unit tests only, so these are a local gate.
 *
 * Each suite gets a throwaway database, migrated from scratch, and drops it afterwards, so
 * suites never see each other's rows and a failed run leaves nothing behind but that database.
 */
import { describe } from 'vitest'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { localDatabaseUrl } from '../setup/localDatabase.js'
import { createPostgres } from '../../src/db/postgres.js'
import { migrate } from '../../src/db/migrate.js'
import { fundNewAccounts } from '../../src/books/funding.js'
import { findInstruments } from '../../src/instruments/quotes.js'
import { registerInstrument } from '../../src/instruments/store.js'

const ADMIN_URL = localDatabaseUrl('TEST_DATABASE_URL')

/** `describe` when a test database is configured, `describe.skip` otherwise. */
export const describeDb = ADMIN_URL ? describe : describe.skip

const quiet = { info() {}, warn() {}, error() {}, debug() {}, log() {} }

/**
 * Create and migrate a fresh database.
 * @returns {Promise<{ pg: object, drop: () => Promise<void> }>}
 */
export async function freshDatabase() {
  const name = `stp_test_${randomBytes(6).toString('hex')}`
  await adminQuery(`CREATE DATABASE ${name}`)

  const url = new URL(ADMIN_URL)
  url.pathname = `/${name}`
  const handle = createPostgres({ connectionString: url.toString(), max: 5, logger: quiet })
  await migrate(handle, { logger: quiet })

  return {
    pg: handle,
    drop: async () => {
      await handle.close()
      await adminQuery(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    },
  }
}

/** Lets orders fill whatever time the tests run. */
export const alwaysOpen = () => true

/** For suites about something else, whose orders are larger or come faster than a person's. */
export const noOrderLimits = { maxOrderCents: 0, maxPerMinute: 0 }

/** Give every account opening capital and make some shares tradable. */
export async function seed(pg, { cashCents = 100_000_000, symbols = ['AAPL', 'IBM', 'MSFT', 'ORCL'] } = {}) {
  await fundNewAccounts(pg, cashCents)
  for (const symbol of symbols) await registerInstrument(pg, { symbol, name: symbol, assetClass: 'EQUITY', currency: 'USD', exchange: 'NMS' })
}

/**
 * Prices a test sets by hand. `prices` maps a symbol to a number, or to any fields of a quote;
 * unless told otherwise there is no volume to limit a fill.
 */
export function testQuotes(pg, prices) {
  return {
    async get(symbols) {
      const quotes = new Map()
      for (const [symbol, instrument] of await findInstruments(pg, symbols)) {
        const set = typeof prices[symbol] === 'object' ? prices[symbol] : { price: prices[symbol] ?? null }
        quotes.set(symbol, { instrument, price: null, volume: null, barTs: null, underlyingPrice: null, ...set })
      }
      return quotes
    },
  }
}

async function adminQuery(sql) {
  const client = new pg.Client({ connectionString: ADMIN_URL })
  await client.connect()
  try {
    await client.query(sql)
  } finally {
    await client.end()
  }
}
