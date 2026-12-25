import { it, expect, beforeAll, afterAll } from 'vitest'
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, seed, testQuotes } from './harness.js'
import { createApp } from '../../src/app.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { exportParquet } from '../../src/archive/parquet.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'

describeDb('Parquet archive', () => {
  let db
  let dir
  let copies
  let reads = 0
  let day

  beforeAll(async () => {
    db = await freshDatabase()
    dir = await mkdtemp(path.join(tmpdir(), "stp-archive-it's-"))
    copies = await mkdtemp(path.join(tmpdir(), 'stp-archive-copies-'))
    const duck = openDatabase(':memory:')
    await initSchema(duck)
    await seed(db.pg)
    const deps = { pg: db.pg, quotes: testQuotes(db.pg, { AAPL: 150.25 }), isOpen: alwaysOpen }
    const app = createApp(duck, deps)
    const res = await request(app).post('/api/orders').send({
      clientOrderId: 'P-1', accountId: 'PAPER-001', symbol: 'AAPL', side: 'BUY', orderType: 'LIMIT', quantity: 777, limitPrice: 150.25,
    })
    for (const id of (await executeOrder(deps, res.body.order.id)).executionIds) await settleExecution(deps, id)
    day = new Date().toISOString().slice(0, 10)
  })
  afterAll(async () => {
    await db?.drop()
    if (dir) await rm(dir, { recursive: true, force: true })
    if (copies) await rm(copies, { recursive: true, force: true }).catch(() => {}) // still open on Windows
  })

  // Reads a copy: this DuckDB driver keeps a file it has read open until it is garbage
  // collected, and Windows will not replace an open file.
  async function read(dataset, select) {
    const copy = path.join(copies, `${dataset}-${reads++}`)
    await cp(path.join(dir, dataset), copy, { recursive: true })
    const files = `${copy.replaceAll("'", "''")}/*/*.parquet`
    return openDatabase(':memory:').all(`SELECT ${select} FROM read_parquet('${files}', hive_partitioning = true)`)
  }
  const run = () => exportParquet({ pg: db.pg, dir, from: day, to: day })

  it('exports exactly what Postgres holds, in types that keep money exact', async () => {
    const files = await run()
    expect(files.map((f) => f.dataset)).toEqual(['order_events', 'executions', 'journal_lines'])

    const totals = await db.pg.one('SELECT sum(debit_cents)::bigint AS d, count(*)::int AS n FROM journal_lines')
    const [journal] = await read('journal_lines', 'sum(debit_cents)::BIGINT d, sum(credit_cents)::BIGINT c, count(*)::INT n, min(typeof(debit_cents)) t')
    expect(journal).toEqual({ d: BigInt(totals.d), c: BigInt(totals.d), n: totals.n, t: 'BIGINT' })

    const [fills] = await read('executions', 'sum(quantity)::INT q, min(typeof(quantity)) t')
    expect(fills).toEqual({ q: 777, t: 'DECIMAL(28,8)' })

    const [first] = await read('order_events', 'min(occurred_at)::VARCHAR AS at')
    const pgFirst = await db.pg.one(`SELECT min(occurred_at) AS at FROM order_events`)
    expect(first.at.slice(0, 22)).toBe(pgFirst.at.toISOString().replace('T', ' ').slice(0, 22))
  })

  it('can be repeated without duplicating rows or leaving partial files', async () => {
    const again = await run()
    const [{ n }] = await read('journal_lines', 'count(*)::INT n')
    expect(n).toBe(again.find((f) => f.dataset === 'journal_lines').rows)
    expect(await readdir(path.join(dir, 'journal_lines', `dt=${day}`))).toEqual(['data.parquet'])
  })

  it('writes nothing for a day with no rows', async () => {
    expect(await exportParquet({ pg: db.pg, dir, from: '2020-01-01', to: '2020-01-02' })).toEqual([])
  })
})
