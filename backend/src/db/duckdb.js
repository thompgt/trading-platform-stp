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
 * Open a database and return plain `run` / `all` / `close` functions over one connection.
 * Opening happens in the background; a failure surfaces from the first call that needs it.
 */
export function openDatabase(path) {
  const opening = DuckDBInstance.create(path).then(async (instance) => ({ instance, conn: await instance.connect() }))
  opening.catch(() => {}) // reported by the first query, not as an unhandled rejection

  async function timed(sql, params, query) {
    const end = duckdbQueryDuration.startTimer({ operation: operationOf(sql) })
    try {
      const { conn } = await opening
      return await query(conn, params.length > 0 ? params.map(toDuck) : undefined)
    } finally {
      end()
    }
  }

  return {
    run: (sql, ...params) =>
      timed(sql, params, async (conn, values) => {
        await conn.run(sql, values)
      }),
    all: (sql, ...params) =>
      timed(sql, params, async (conn, values) => (await conn.runAndReadAll(sql, values)).getRowObjectsJS()),
    async close() {
      const { instance, conn } = await opening
      conn.closeSync()
      instance.closeSync()
    },
  }
}

export async function initSchema(db) {
  await db.run(`
    CREATE TABLE IF NOT EXISTS bars (
      symbol VARCHAR NOT NULL,
      ts TIMESTAMP NOT NULL,
      open DOUBLE,
      high DOUBLE,
      low DOUBLE,
      close DOUBLE,
      volume BIGINT,
      PRIMARY KEY (symbol, ts)
    )
  `)
}
