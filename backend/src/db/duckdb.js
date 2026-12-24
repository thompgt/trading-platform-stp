import { DuckDBInstance, DuckDBTimestampValue } from '@duckdb/node-api'
import { duckdbQueryDuration } from '../metrics/registry.js'

/**
 * First SQL keyword of a statement, used as the Prometheus `operation` label. The full
 * statement would be unbounded cardinality; the verb is enough to tell a slow read from
 * a slow write.
 */
function operationOf(sql) {
  return sql.trim().split(/\s+/, 1)[0].toUpperCase() || 'UNKNOWN'
}

/** The driver takes its own timestamp type, in microseconds, rather than a Date. */
const toDuck = (value) => (value instanceof Date ? new DuckDBTimestampValue(BigInt(value.getTime()) * 1000n) : value)

/**
 * Open a database and return plain `run` / `all` / `transaction` / `close` functions.
 * Opening happens in the background; a failure surfaces from the first call that needs it.
 *
 * Reads and single statements share one connection. Transactions get their own and run one at a
 * time: a transaction belongs to a connection, so two sharing one would commit or roll back
 * each other's rows.
 */
export function openDatabase(path) {
  const opening = DuckDBInstance.create(path).then(async (instance) => ({
    instance,
    conn: await instance.connect(),
    writer: await instance.connect(),
  }))
  opening.catch(() => {}) // reported by the first query, not as an unhandled rejection
  let lastTransaction = Promise.resolve()

  /** The last statement sent down each connection. */
  const last = { conn: Promise.resolve(), writer: Promise.resolve() }

  /**
   * One statement at a time per connection. Two at once on the same one make the driver fail
   * now and then with no reason given ("Failed to execute prepared statement").
   */
  async function timed(connection, sql, params, query) {
    const end = duckdbQueryDuration.startTimer({ operation: operationOf(sql) })
    const result = last[connection].then(async () => {
      const conn = (await opening)[connection]
      return query(conn, params.length > 0 ? params.map(toDuck) : undefined)
    })
    last[connection] = result.catch(() => {})
    try {
      return await result
    } finally {
      end()
    }
  }

  const handle = (connection) => ({
    run: (sql, ...params) =>
      timed(connection, sql, params, async (conn, values) => {
        await conn.run(sql, values)
      }),
    all: (sql, ...params) =>
      timed(connection, sql, params, async (conn, values) => (await conn.runAndReadAll(sql, values)).getRowObjectsJS()),
  })

  async function runTransaction(fn) {
    const tx = handle('writer')
    await tx.run('BEGIN TRANSACTION')
    try {
      const result = await fn(tx)
      await tx.run('COMMIT')
      return result
    } catch (err) {
      // Best effort: if the rollback itself fails, the original error is the useful one.
      await tx.run('ROLLBACK').catch(() => {})
      throw err
    }
  }

  return {
    ...handle('conn'),
    /** Run `fn(tx)` in a transaction, after any already under way. */
    transaction(fn) {
      const result = lastTransaction.then(() => runTransaction(fn))
      lastTransaction = result.catch(() => {})
      return result
    },
    async close() {
      const { instance, conn, writer } = await opening
      await lastTransaction
      await last.conn
      conn.closeSync()
      writer.closeSync()
      instance.closeSync()
    },
  }
}

const CREATE_BARS = `
  CREATE TABLE IF NOT EXISTS bars (
    symbol VARCHAR NOT NULL,
    bar_size VARCHAR NOT NULL,
    ts TIMESTAMP NOT NULL,
    open DOUBLE,
    high DOUBLE,
    low DOUBLE,
    close DOUBLE,
    volume BIGINT,
    PRIMARY KEY (symbol, bar_size, ts)
  )`

export async function initSchema(db) {
  const columns = await db.all(`SELECT column_name FROM information_schema.columns WHERE table_name = 'bars'`)
  if (columns.length > 0 && !columns.some((c) => c.column_name === 'bar_size')) await addBarSize(db)
  await db.run(CREATE_BARS)
  // As the provider reports them: per share, restated for later splits like the closes are.
  await db.run(`
    CREATE TABLE IF NOT EXISTS dividends (
      symbol VARCHAR NOT NULL,
      ex_date DATE NOT NULL,
      amount DOUBLE NOT NULL,
      PRIMARY KEY (symbol, ex_date)
    )
  `)
}

/**
 * Upgrade a table written before bars had a size. The size was never recorded, so it is inferred:
 * a day holding one bar is daily, and any other day takes the smallest gap between its bars.
 */
async function addBarSize(db) {
  await db.transaction(async (tx) => {
    await tx.run('ALTER TABLE bars RENAME TO bars_unsized')
    await tx.run(CREATE_BARS)
    await tx.run(`
      INSERT INTO bars
      WITH gaps AS (
        SELECT *, date_trunc('day', ts) AS day,
               date_diff('minute', lag(ts) OVER (PARTITION BY symbol, date_trunc('day', ts) ORDER BY ts), ts) AS gap
          FROM bars_unsized
      ), sized AS (
        SELECT *, min(gap) OVER (PARTITION BY symbol, day) AS step FROM gaps
      )
      SELECT symbol,
             CASE WHEN step IS NULL THEN '1d' WHEN step <= 1 THEN '1m' WHEN step <= 2 THEN '2m'
                  WHEN step <= 5 THEN '5m' WHEN step <= 15 THEN '15m' WHEN step <= 30 THEN '30m' ELSE '60m' END,
             CASE WHEN step IS NULL THEN day ELSE ts END, open, high, low, close, volume
        FROM sized`)
    await tx.run('DROP TABLE bars_unsized')
  })
}
