/**
 * `npm run test:db [-- vitest arguments]`
 *
 * Starts a throwaway Postgres and QuestDB in Docker, runs every suite that needs a real database,
 * and removes the two containers again, also after a failure or Ctrl-C. Nothing else is touched:
 * each container is removed by the id Docker gave when this script created it.
 *
 * With TEST_DATABASE_URL (and optionally TEST_PG_CONTAINER, TEST_QUESTDB_URL) set, it uses those
 * instead of starting its own. They have to be on this machine.
 */
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { localDatabaseUrl } from '../test/setup/localDatabase.js'

const run = promisify(execFile)
const docker = async (...args) => (await run('docker', args)).stdout.trim()
const root = fileURLToPath(new URL('..', import.meta.url))
const password = randomBytes(12).toString('hex')
const started = []
let child = null
let interrupted = false

/** Start a container on a free port of this machine only, and wait until it answers a query. */
async function start({ image, port, env, user, database }) {
  const id = await docker(
    'run', '--detach', '--publish', `127.0.0.1::${port}`, '--label', 'stp.test-db=true',
    ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]), image,
  )
  started.push(id)
  const hostPort = (await docker('port', id, `${port}/tcp`)).split('\n')[0].split(':').at(-1)
  const url = `postgres://${user}:${password}@127.0.0.1:${hostPort}/${database}`
  for (const giveUpAt = Date.now() + 90_000; ;) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2_000 })
    client.on('error', () => {})
    try {
      await client.connect()
      await client.query('SELECT 1')
      return { id, url }
    } catch (err) {
      if (interrupted || Date.now() > giveUpAt) throw new Error(`${image} did not become ready: ${err.message}`, { cause: err })
      await sleep(500)
    } finally {
      await client.end().catch(() => {})
    }
  }
}

async function cleanUp() {
  while (started.length > 0) {
    const id = started.pop()
    await docker('rm', '--force', '--volumes', id).catch((err) => console.error(`Could not remove container ${id}: ${err.message}`))
  }
}

function runTests(env) {
  return new Promise((resolve, reject) => {
    child = spawn(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.db.config.js', ...process.argv.slice(2)],
      { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } },
    )
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

// The tests get the same signal and stop, and then the `finally` below cleans up.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; child?.kill(signal) })

try {
  const env = { TEST_DATABASE_URL: localDatabaseUrl('TEST_DATABASE_URL'), TEST_QUESTDB_URL: localDatabaseUrl('TEST_QUESTDB_URL') }
  if (!env.TEST_DATABASE_URL) {
    await docker('version', '--format', '{{.Server.Version}}').catch(() => {
      throw new Error('Docker is not running. Start it, or set TEST_DATABASE_URL to a Postgres on this machine')
    })
    console.log('Starting a throwaway Postgres and QuestDB')
    const postgres = await start({
      image: 'postgres:17-alpine', port: 5432, user: 'postgres', database: 'postgres', env: { POSTGRES_PASSWORD: password },
    })
    env.TEST_DATABASE_URL = postgres.url
    env.TEST_PG_CONTAINER = postgres.id
    env.TEST_QUESTDB_URL ??= (await start({
      image: 'questdb/questdb:10.4.0', port: 8812, user: 'stp', database: 'qdb',
      env: { QDB_PG_USER: 'stp', QDB_PG_PASSWORD: password, QDB_TELEMETRY_ENABLED: 'false' },
    })).url
  }
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
  if (interrupted) throw new Error('Stopped before the tests began')
  process.exitCode = await runTests(env)
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
} finally {
  await cleanUp()
}
