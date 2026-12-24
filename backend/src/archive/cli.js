/**
 * `npm run archive -- [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--dir path]`
 *
 * Defaults to yesterday and today (UTC): yesterday again, because a transaction that began
 * before midnight can commit after it.
 */
import 'dotenv/config'
import { parseArgs } from 'node:util'
import { createPostgres } from '../db/postgres.js'
import { exportParquet } from './parquet.js'

const utcDay = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)

let pg
try {
  const { values } = parseArgs({
    options: { from: { type: 'string' }, to: { type: 'string' }, dir: { type: 'string' } },
  })
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set: the archive is exported from Postgres')
  pg = createPostgres({ connectionString: process.env.DATABASE_URL, max: 2 })
  const to = values.to ?? utcDay()
  const files = await exportParquet({
    pg,
    dir: values.dir ?? process.env.ARCHIVE_DIR ?? './data/archive',
    from: values.from ?? (values.to ? to : utcDay(-1)),
    to,
  })
  for (const { file, rows } of files) console.log(`${rows} rows  ${file}`)
  if (files.length === 0) console.log('Nothing to export for those days')
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
} finally {
  await pg?.close()
}
