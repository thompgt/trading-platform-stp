import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import request from 'supertest'
import { alwaysOpen, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { createBackup, restoreBackup } from '../../src/backup/backup.js'
import { migrate } from '../../src/db/migrate.js'
import { createPostgres } from '../../src/db/postgres.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'

/**
 * Uses the pg_dump inside the container Postgres runs in, named by TEST_PG_CONTAINER, so that the
 * tools always match the server. Skipped without it.
 */
const container = process.env.TEST_PG_CONTAINER
const ready = process.env.TEST_DATABASE_URL && container

;(ready ? describe : describe.skip)('backup and restore', () => {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const restored = `stp_test_${randomBytes(6).toString('hex')}`
  let db
  let dir
  let url
  const urlOf = (name) => Object.assign(new URL(process.env.TEST_DATABASE_URL), { pathname: `/${name}` }).toString()
  const admin = async (sql, params) => {
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
    await client.connect()
    try {
      return (await client.query(sql, params)).rows
    } finally {
      await client.end()
    }
  }
  const scratchDatabases = () => admin(`SELECT datname FROM pg_database WHERE datname LIKE 'stp_restore_check_%'`)

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'stp-backup-'))
    db = await freshDatabase()
    url = urlOf((await db.pg.one('SELECT current_database() AS name')).name)
    await seed(db.pg)
    const deps = { pg: db.pg, quotes: testQuotes(db.pg, { AAPL: 150 }), isOpen: alwaysOpen }
    const res = await request(createApp({}, deps)).post('/api/orders').send({
      clientOrderId: randomUUID(), accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'MARKET', quantity: 100,
    })
    for (const id of (await executeOrder(deps, res.body.order.id)).executionIds) await settleExecution(deps, id)
  }, 60_000)
  afterAll(async () => {
    await db?.drop()
    if (ready) await admin(`DROP DATABASE IF EXISTS ${restored} WITH (FORCE)`)
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  it('restores to a working copy: same rows, same rules, next to the original', async () => {
    const { file, tables, rows } = await createBackup({ url, dir, container })
    expect(tables).toBeGreaterThan(20)
    expect(rows).toBeGreaterThan(30)
    // Traded after the backup, so it must not be in the copy.
    await db.pg.query(`INSERT INTO accounts (id, name) VALUES ('LATER', 'Opened after the backup')`)
    await restoreBackup({ url, container, file, to: restored })

    const copy = createPostgres({ connectionString: urlOf(restored), max: 2, logger: quiet })
    try {
      expect(await copy.query('SELECT * FROM orders')).toEqual(await db.pg.query('SELECT * FROM orders'))
      expect(await copy.query('SELECT * FROM journal_lines ORDER BY id')).toEqual(await db.pg.query('SELECT * FROM journal_lines ORDER BY id'))
      expect(await copy.query(`SELECT 1 FROM accounts WHERE id = 'LATER'`)).toEqual([])
      expect(await migrate(copy, { logger: quiet })).toEqual([])
      await expect(copy.query(`UPDATE order_events SET actor = 'x'`)).rejects.toThrow(/append-only/)
      const app = createApp({}, { pg: copy, quotes: testQuotes(copy, { AAPL: 150 }) })
      await request(app).post('/api/orders').send({
        clientOrderId: randomUUID(), accountId: 'PAPER-001', symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: 100,
      }).expect(201)
    } finally {
      await copy.close()
    }
    await expect(restoreBackup({ url, container, file, to: restored })).rejects.toThrow(/already exists/)
    expect(await scratchDatabases()).toEqual([])
  }, 60_000)

  it('refuses a damaged backup and one that does not hold what it should, leaving no database behind', async () => {
    const [name] = (await readdir(dir)).filter((n) => n.endsWith('.dump'))
    const manifest = JSON.parse(await readFile(join(dir, name.replace('.dump', '.json')), 'utf8'))
    const dump = await readFile(join(dir, name))
    const to = `${restored}_bad`
    const attempt = async (bytes, contents) => {
      await writeFile(join(dir, 'bad.dump'), bytes)
      await writeFile(join(dir, 'bad.json'), JSON.stringify({ ...manifest, contents }))
      return restoreBackup({ url, container, file: join(dir, 'bad.dump'), to })
    }
    await expect(attempt(dump.subarray(0, dump.length / 2), manifest.contents)).rejects.toThrow(/pg_restore failed/)
    const altered = { ...manifest.contents, 'public.orders': { ...manifest.contents['public.orders'], checksum: '1' } }
    await expect(attempt(dump, altered)).rejects.toThrow(/not what was backed up: public\.orders/)
    expect(await admin('SELECT 1 FROM pg_database WHERE datname = $1', [to])).toEqual([])
  }, 60_000)

  it('keeps the newest backups and touches nothing else in the folder', async () => {
    const own = await mkdtemp(join(tmpdir(), 'stp-backup-'))
    try {
      await writeFile(join(own, 'notes.dump'), 'mine')
      const name = new URL(url).pathname.slice(1)
      for (const day of ['01', '02']) for (const ext of ['dump', 'json']) await writeFile(join(own, `${name}-202601${day}T000000Z.${ext}`), '')
      const { deleted } = await createBackup({ url, dir: own, container, keep: 2, now: () => new Date('2026-01-03T00:00:00Z') })
      expect(deleted).toEqual([`${name}-20260101T000000Z.dump`])
      expect((await readdir(own)).sort()).toEqual(
        ['notes.dump', ...['02', '03'].flatMap((d) => [`${name}-202601${d}T000000Z.dump`, `${name}-202601${d}T000000Z.json`])].sort(),
      )
    } finally {
      await rm(own, { recursive: true, force: true })
    }
  }, 60_000)

  it('leaves nothing that looks like a backup when it fails', async () => {
    const own = await mkdtemp(join(tmpdir(), 'stp-backup-'))
    try {
      await expect(createBackup({ url, dir: own, container: 'no-such-container' })).rejects.toThrow(/pg_dump failed/)
      expect(await readdir(own)).toEqual([])
      expect(await scratchDatabases()).toEqual([])
    } finally {
      await rm(own, { recursive: true, force: true })
    }
  }, 60_000)
})
