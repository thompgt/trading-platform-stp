import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { openDatabase } from '../db/duckdb.js'
import { httpError } from '../middleware/errors.js'

const FETCH_ROWS = 1000
const INSERT_ROWS = 500

/** Where the archive lives, for the CLI and the API alike. */
export const archiveDir = (env = process.env) => env.ARCHIVE_DIR || './data/archive'

/** A timestamptz column as UTC text, which DuckDB reads into a plain TIMESTAMP without loss. */
const utc = (column) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')`

/**
 * The append-only tables, each partitioned by the UTC day its rows were written. Only these:
 * a row that can still change does not belong in a file. Money stays in integer cents and
 * prices in integer micro-dollars, as in Postgres.
 */
export const DATASETS = {
  order_events: {
    day: 'e.occurred_at',
    order: 'e.id',
    from: 'order_events e JOIN orders o ON o.id = e.order_id',
    columns: [
      ['event_id', 'BIGINT', 'e.id'],
      ['order_id', 'VARCHAR', 'e.order_id'],
      ['account_id', 'VARCHAR', 'o.account_id'],
      ['symbol', 'VARCHAR', 'o.symbol'],
      ['sequence', 'INTEGER', 'e.sequence'],
      ['event_type', 'VARCHAR', 'e.event_type'],
      ['from_status', 'VARCHAR', 'e.from_status'],
      ['to_status', 'VARCHAR', 'e.to_status'],
      ['actor', 'VARCHAR', 'e.actor'],
      ['payload_json', 'VARCHAR', 'e.payload::text'],
      ['occurred_at', 'TIMESTAMP', utc('e.occurred_at')],
    ],
  },
  executions: {
    day: 'e.created_at',
    order: 'e.created_at, e.id',
    from: 'executions e JOIN orders o ON o.id = e.order_id',
    columns: [
      ['execution_id', 'VARCHAR', 'e.id'],
      ['order_id', 'VARCHAR', 'e.order_id'],
      ['account_id', 'VARCHAR', 'o.account_id'],
      ['symbol', 'VARCHAR', 'o.symbol'],
      ['side', 'VARCHAR', 'o.side'],
      ['venue', 'VARCHAR', 'e.venue'],
      ['quantity', 'DECIMAL(28,8)', 'e.quantity'],
      ['price_micros', 'BIGINT', 'e.price'],
      ['fee_cents', 'BIGINT', 'e.fee_cents'],
      ['executed_at', 'TIMESTAMP', utc('e.executed_at')],
    ],
  },
  journal_lines: {
    day: 'j.posted_at',
    order: 'j.posted_at, j.id, l.id',
    from: 'journal_lines l JOIN journal_entries j ON j.id = l.entry_id',
    columns: [
      ['line_id', 'VARCHAR', 'l.id'],
      ['entry_id', 'VARCHAR', 'l.entry_id'],
      ['reference_type', 'VARCHAR', 'j.reference_type'],
      ['reference_id', 'VARCHAR', 'j.reference_id'],
      ['account_id', 'VARCHAR', 'l.account_id'],
      ['ledger_code', 'VARCHAR', 'l.ledger_code'],
      ['debit_cents', 'BIGINT', 'l.debit_cents'],
      ['credit_cents', 'BIGINT', 'l.credit_cents'],
      ['posted_at', 'TIMESTAMP', utc('j.posted_at')],
    ],
  },
}

/** Every UTC day from `from` to `to`, inclusive, as YYYY-MM-DD. */
export function daysBetween(from, to) {
  for (const day of [from, to]) {
    const date = new Date(`${day}T00:00:00Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(+date) || !date.toISOString().startsWith(day)) {
      throw new Error(`Not a date: "${day}" (expected YYYY-MM-DD)`)
    }
  }
  if (from > to) throw new Error(`${from} is after ${to}`)
  const days = []
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    days.push(new Date(t).toISOString().slice(0, 10))
  }
  return days
}

/**
 * Write each dataset's rows for each day to `<dir>/<dataset>/dt=<day>/data.parquet`.
 *
 * Re-running a day replaces its file with the same rows plus any added since, so it is safe to
 * repeat. Files are written beside their final name and renamed, so a reader never sees half of
 * one. Days with no rows write nothing.
 *
 * Each file is read and replaced under its own Postgres lock, so of two exports of the same day,
 * in this process or another, the older rows can never land last. The second one fails with a 409.
 *
 * @returns {Promise<Array<{ dataset: string, day: string, rows: number, file: string }>>}
 */
export async function exportParquet({ pg, dir, from, to }) {
  const days = daysBetween(from, to)
  // Its own in-memory DuckDB: the server holds an exclusive lock on the market data file.
  const duck = openDatabase(':memory:')
  const written = []
  try {
    for (const [dataset, spec] of Object.entries(DATASETS)) {
      const columns = spec.columns.map(([name, type]) => `${name} ${type}`).join(', ')
      for (const day of days) {
        await duck.run(`CREATE OR REPLACE TABLE export (${columns})`)
        const folder = path.join(dir, dataset, `dt=${day}`)
        const file = path.join(folder, 'data.parquet')
        const rows = await pg.transaction(async (tx) => {
          await tx.query('SET TRANSACTION READ ONLY')
          const { locked } = await tx.one('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [`archive:${dataset}:${day}`])
          if (!locked) throw httpError(409, `Another export is writing ${dataset} for ${day}`, { kind: 'already_running' })
          const copied = await copyDay(tx, duck, spec, day)
          // Before the commit, which is what releases the lock.
          if (copied > 0) await replaceFile(duck, folder, file)
          return copied
        })
        if (rows > 0) written.push({ dataset, day, rows, file })
      }
    }
  } finally {
    await duck.close()
  }
  return written
}

async function replaceFile(duck, folder, file) {
  const partial = `${file}.${randomUUID()}.tmp`
  await mkdir(folder, { recursive: true })
  try {
    await duck.run(`COPY export TO '${partial.replaceAll("'", "''")}' (FORMAT parquet, COMPRESSION zstd)`)
    await rename(partial, file)
  } finally {
    await rm(partial, { force: true })
  }
}

/** Stream one day's rows from Postgres into DuckDB through a cursor, a page at a time. */
async function copyDay(tx, duck, spec, day) {
  // `day` was checked by daysBetween; DECLARE takes no bound parameters.
  await tx.query(
    `DECLARE export_rows CURSOR FOR
       SELECT ${spec.columns.map(([name, , sql]) => `(${sql})::text AS ${name}`).join(', ')}
         FROM ${spec.from}
        WHERE ${spec.day} >= '${day}T00:00:00Z'::timestamptz
          AND ${spec.day} < '${day}T00:00:00Z'::timestamptz + interval '24 hours'
        ORDER BY ${spec.order}`,
  )
  const names = spec.columns.map(([name]) => name)
  const tuple = `(${names.map(() => '?').join(', ')})`
  let total = 0
  for (;;) {
    const page = await tx.query(`FETCH ${FETCH_ROWS} FROM export_rows`)
    if (page.length === 0) return total
    for (let i = 0; i < page.length; i += INSERT_ROWS) {
      const chunk = page.slice(i, i + INSERT_ROWS)
      await duck.run(
        `INSERT INTO export VALUES ${chunk.map(() => tuple).join(', ')}`,
        ...chunk.flatMap((row) => names.map((name) => row[name])),
      )
    }
    total += page.length
  }
}
