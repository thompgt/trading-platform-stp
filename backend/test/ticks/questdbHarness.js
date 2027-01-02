/**
 * Real QuestDB for the tick store tests. They run when `TEST_QUESTDB_URL` points at a server on this
 * machine they may create tables on, which `npm run test:db` arranges, and are skipped otherwise.
 */
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import pg from 'pg'
import { localDatabaseUrl } from '../setup/localDatabase.js'
import { describe } from 'vitest'
import { createQuestdbTickStore } from '../../src/ticks/questdbTickStore.js'

export const QUESTDB_URL = localDatabaseUrl('TEST_QUESTDB_URL')
export const describeQuestdb = QUESTDB_URL ? describe : describe.skip

/** A name for tables of a test's own. */
export const newPrefix = () => `test_${randomBytes(6).toString('hex')}`

/** A store on tables of its own, which go when it is closed. */
export function openQuestdb(options = {}) {
  const tablePrefix = newPrefix()
  const store = createQuestdbTickStore({ url: QUESTDB_URL, tablePrefix, logger: { warn() {} }, ...options })
  return { ...store, close: async () => { await store.close(); await dropTables(tablePrefix) } }
}

export async function dropTables(prefix) {
  const client = new pg.Client({ connectionString: QUESTDB_URL })
  await client.connect()
  try {
    for (const table of ['quotes', 'fills']) await client.query(`DROP TABLE IF EXISTS ${prefix}_${table}`)
  } finally {
    await client.end()
  }
}

/**
 * A connection to QuestDB that a test can break. `freeze` keeps connections open and answers nothing,
 * as a stuck server does; `cut` drops them and refuses more, as a stopped one does.
 */
export async function breakableQuestdb() {
  const target = new URL(QUESTDB_URL)
  const sockets = new Set()
  let state = 'open'
  const server = net.createServer((client) => {
    if (state === 'cut') return client.destroy()
    const upstream = net.connect(Number(target.port), target.hostname)
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      sockets.add(from)
      from.on('data', (data) => to.write(data))
      from.on('error', () => {})
      from.on('close', () => { sockets.delete(from); to.destroy() })
      if (state === 'frozen') from.pause()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = new URL(QUESTDB_URL)
  url.host = `127.0.0.1:${server.address().port}`
  const cut = () => { state = 'cut'; for (const s of sockets) s.destroy() }
  return {
    url: url.toString(),
    freeze: () => { state = 'frozen'; for (const s of sockets) s.pause() },
    cut,
    restore: () => { state = 'open'; for (const s of sockets) s.resume() },
    close: () => { cut(); return new Promise((resolve) => server.close(resolve)) },
  }
}
