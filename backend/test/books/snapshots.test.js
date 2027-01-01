import { describe, it, expect, beforeEach } from 'vitest'
import { takeSnapshots } from '../../src/books/snapshots.js'
import { runDailyClose } from '../../src/daily/dailyRun.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { createQuotes } from '../../src/instruments/quotes.js'

const MONDAY = '2026-01-05'
const ACCOUNT = 'PAPER-001'
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

/**
 * Just enough of Postgres for the daily close of one account with 100 AAPL. The SQL itself is
 * checked by test/db/dailyClose.db.test.js; this covers what is decided from its answers.
 */
function fakePg(books) {
  const answer = (sql, params) => {
    if (/^\s*(WITH|SELECT 'unsettled cash')/.test(sql)) return [] // reconciliation finds no differences
    if (sql.includes('INSERT INTO portfolio_snapshots')) {
      books.snapshots.set(`${params[0]} ${params[1]}`, { equityCents: params[2], positions: JSON.parse(params[9]) })
      return []
    }
    if (sql.includes('FROM portfolio_snapshots')) return books.snapshots.has(params.join(' ')) ? [{ found: 1 }] : []
    if (sql.includes('EXISTS (SELECT 1 FROM position_movements')) return [{ changed: books.lastChange > params[1] }]
    if (sql.includes('INSERT INTO daily_runs')) return [{ attempts: 1 }]
    if (sql.includes('UPDATE daily_runs')) {
      return [{ business_date: params[2], status: params[0], attempts: 1, result: JSON.parse(params[1]), started_at: new Date(), finished_at: new Date() }]
    }
    if (sql.includes('min(e.posted_at)')) return [{ day: '2025-12-01' }]
    if (sql.includes('SELECT id FROM accounts')) return [{ id: ACCOUNT }]
    if (sql.includes('sum(debit_cents - credit_cents)')) return [{ ledger_code: '1000', cents: books.cashCents }]
    if (sql.includes('i.price_symbol AS symbol')) return [{ symbol: 'AAPL', needed: true }]
    if (sql.startsWith('SELECT symbol FROM positions')) return [{ symbol: 'AAPL' }]
    if (/FROM instruments WHERE symbol = ANY/.test(sql)) return [INSTRUMENT]
    if (/FROM positions p/.test(sql)) return [{ ...INSTRUMENT, quantity: books.quantity, cost_cents: 1_000_000 }]
    return []
  }
  const pg = {
    query: async (sql, params = []) => answer(sql, params),
    one: async (sql, params = []) => answer(sql, params)[0] ?? null,
    transaction: async (fn) => fn(pg),
  }
  return pg
}

const INSTRUMENT = { symbol: 'AAPL', name: 'Apple Inc.', asset_class: 'EQUITY', currency: 'USD', price_symbol: 'AAPL', multiplier: '1', status: 'ACTIVE' }

describe('snapshots of a closed day', () => {
  let books
  let deps
  let prices

  beforeEach(async () => {
    books = { snapshots: new Map(), quantity: 100, cashCents: 5_000_000, lastChange: '2025-12-01' }
    prices = { [MONDAY]: 150 }
    const db = openDatabase(':memory:')
    await initSchema(db)
    const pg = fakePg(books)
    const fetchData = async (symbol, { period2 }) => ({
      bars: Object.entries(prices).filter(([day]) => new Date(day) < period2).map(([day, price]) => (
        { symbol, barSize: '1d', ts: new Date(day), open: price, high: price, low: price, close: price, volume: 1e6 })),
      splits: [], dividends: [], instrument: { symbol, name: symbol, assetClass: 'EQUITY', currency: 'USD', exchange: 'NMS' },
    })
    // Tuesday, 14:00 in New York: the last closed session is Monday's.
    deps = { pg, db, quotes: createQuotes({ db, pg }), fetchData, logger: quiet, now: () => new Date('2026-01-06T19:00:00Z') }
  })
  const monday = () => books.snapshots.get(`${ACCOUNT} ${MONDAY}`)
  const runNow = () => runDailyClose(deps, { again: true })

  it('records a late close while nothing has changed since', async () => {
    expect(await runNow()).toMatchObject({ date: MONDAY, status: 'COMPLETED', result: { snapshots: [ACCOUNT], snapshotsSkipped: [] } })
    expect(monday()).toMatchObject({ equityCents: 6_500_000, positions: [{ quantity: 100, price: 150 }] })
  })

  it('keeps Monday\'s snapshot when Tuesday\'s trades are in the books, and still runs the rest', async () => {
    await runNow()
    const closed = monday()
    Object.assign(books, { quantity: 300, cashCents: 2_000_000, lastChange: '2026-01-06' })
    const again = await runNow()
    expect(monday()).toEqual(closed)
    expect(again).toMatchObject({
      status: 'COMPLETED',
      result: { refreshed: ['AAPL'], snapshots: [], snapshotsSkipped: [{ accountId: ACCOUNT, reason: 'the account has changed since that day', kept: true }] },
    })
  })

  it('leaves a missed day missing, and says so, once the account has changed', async () => {
    books.lastChange = '2026-01-06'
    expect(await runNow()).toMatchObject({ status: 'COMPLETED', result: { snapshots: [], snapshotsSkipped: [{ kept: false }] } })
    expect(monday()).toBeUndefined()
  })

  it('does not value a closed day at a later day\'s price', async () => {
    await runNow()
    await deps.db.run(`INSERT INTO bars (symbol, bar_size, ts, open, high, low, close, volume) VALUES ('AAPL', '5m', '2026-01-06 15:00:00', 170, 170, 170, 170, 10)`)
    expect(await takeSnapshots(deps, MONDAY)).toEqual({ taken: [], skipped: [{ accountId: ACCOUNT, reason: 'later prices are in for AAPL', kept: true }] })
    expect(monday().positions[0].price).toBe(150)
  })

  it('records the day when a failed close is tried again', async () => {
    prices = { '2026-01-02': 148 }
    expect(await runNow()).toMatchObject({ status: 'FAILED' })
    expect(monday()).toBeUndefined()
    prices[MONDAY] = 150
    expect(await runNow()).toMatchObject({ status: 'COMPLETED', result: { snapshots: [ACCOUNT] } })
    expect(monday().equityCents).toBe(6_500_000)
  })
})
