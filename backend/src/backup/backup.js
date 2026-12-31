/**
 * Backups of Postgres that are known to restore.
 *
 * A dump nobody has restored is a guess. So every backup here is restored into a scratch
 * database straight away and compared with the original, table by table; one that differs is
 * deleted and reported as a failure. The comparison is saved beside the dump, and a real
 * restore is checked against it again.
 *
 * Postgres is all that needs backing up. DuckDB holds only what can be downloaded again or
 * copied from Postgres (see db/postgres.js).
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import pg from 'pg'

const quoted = (name) => `"${name.replaceAll('"', '""')}"`
const manifestOf = (file) => file.replace(/\.dump$/, '.json')

/** The same server, another database. */
function withDatabase(url, database) {
  const other = new URL(url)
  other.pathname = `/${encodeURIComponent(database)}`
  return other.toString()
}
const databaseOf = (url) => decodeURIComponent(new URL(url).pathname.slice(1))

async function connected(url, fn) {
  const client = new pg.Client({ connectionString: url })
  // A lost connection also rejects the query in flight, which is where it is reported.
  client.on('error', () => {})
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * What every table holds: its number of rows and a checksum of their contents, whatever order
 * they come in. The time zone is fixed because it changes how a timestamp is written.
 */
async function fingerprint(client) {
  await client.query(`SET LOCAL timezone = 'UTC'`)
  const { rows: tables } = await client.query(
    `SELECT schemaname, tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`,
  )
  const contents = {}
  for (const { schemaname, tablename } of tables) {
    const { rows: [row] } = await client.query(
      `SELECT count(*)::text AS rows, COALESCE(sum(hashtextextended(t::text, 0)::numeric), 0)::text AS checksum
         FROM ${quoted(schemaname)}.${quoted(tablename)} t`,
    )
    contents[`${schemaname}.${tablename}`] = row
  }
  return contents
}

const inSnapshot = (client, fn) =>
  (async () => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    try {
      return await fn()
    } finally {
      await client.query('ROLLBACK').catch(() => {})
    }
  })()

function differences(expected, actual) {
  return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
    .filter((table) => expected[table]?.rows !== actual[table]?.rows || expected[table]?.checksum !== actual[table]?.checksum)
    .map((table) => `${table} (${expected[table]?.rows ?? 'no'} rows backed up, ${actual[table]?.rows ?? 'no'} restored)`)
}

/**
 * Run pg_dump or pg_restore, here or inside the container Postgres runs in. The password goes
 * through the environment, never the command line, where other programs could read it.
 */
async function runTool(tool, args, { url, container, input, output }) {
  const { hostname, port, username, password } = new URL(url)
  const inside = container != null
  const connection = ['-h', inside ? '127.0.0.1' : hostname, '-p', inside ? '5432' : port || '5432', '-U', decodeURIComponent(username), '--no-password']
  const command = inside ? 'docker' : tool
  const child = spawn(command, [...(inside ? ['exec', '-i', '-e', 'PGPASSWORD', container, tool] : []), ...connection, ...args], {
    env: { ...process.env, PGPASSWORD: decodeURIComponent(password) },
    stdio: [input ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore', 'pipe'],
    windowsHide: true,
  })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (text) => { errors = (errors + text).slice(-4000) })
  const finished = new Promise((resolve, reject) => {
    child.on('error', (err) =>
      reject(err.code !== 'ENOENT' ? err : new Error(inside
        ? 'docker was not found'
        : `${tool} was not found. If Postgres runs in Docker, name its container: --container stp-postgres`)))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${tool} failed: ${errors.trim() || `exit code ${code}`}`))))
  })
  const streams = [
    ...(input ? [pipeline(createReadStream(input), child.stdin)] : []),
    ...(output ? [pipeline(child.stdout, createWriteStream(output, { flags: 'wx', mode: 0o600 }))] : []),
  ]
  // The tool's own message says more than the broken pipe it causes, so it is reported first.
  const [tooling, ...piping] = await Promise.allSettled([finished, ...streams])
  for (const result of [tooling, ...piping]) if (result.status === 'rejected') throw result.reason
}

/** Restore a dump into a database that must not exist yet, and compare it with what was backed up. */
async function restoreInto({ url, file, database, container, expected }) {
  await connected(url, (client) => client.query(`CREATE DATABASE ${quoted(database)} TEMPLATE template0`))
  try {
    await runTool('pg_restore', ['-d', database, '--no-owner', '--no-privileges', '--exit-on-error'], { url, container, input: file })
    const actual = await connected(withDatabase(url, database), (client) => inSnapshot(client, () => fingerprint(client)))
    const wrong = differences(expected, actual)
    if (wrong.length > 0) throw new Error(`The restored data is not what was backed up: ${wrong.join(', ')}`)
  } catch (err) {
    // Created a moment ago by this function, so nothing else can be in it.
    await connected(url, (client) => client.query(`DROP DATABASE IF EXISTS ${quoted(database)} WITH (FORCE)`)).catch(() => {})
    throw err
  }
}

/**
 * Back up a database and prove the backup restores.
 *
 * @param {object} options
 * @param {string} options.url the database, as in DATABASE_URL; its user must be allowed to create databases
 * @param {string} options.dir where backups are kept
 * @param {string} [options.container] the Docker container Postgres runs in, to use its own tools
 * @param {number} [options.keep] how many of this database's backups to keep; older ones are deleted
 * @param {() => Date} [options.now]
 * @returns {Promise<{ file: string, tables: number, rows: number, deleted: string[] }>}
 */
export async function createBackup({ url, dir, container, keep = 14, now = () => new Date() }) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error('keep must be a whole number, at least 1')
  const database = databaseOf(url)
  const createdAt = now().toISOString()
  const prefix = `${database.replace(/[^A-Za-z0-9_-]/g, '_')}-`
  const file = join(dir, `${prefix}${createdAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.dump`)
  // Under another name until it is proven, so an interrupted run never looks like a backup.
  const unproven = `${file}.unproven`
  await mkdir(dir, { recursive: true })

  try {
    // The dump and the checksums read one snapshot, so trading can go on meanwhile.
    const contents = await connected(url, (client) =>
      inSnapshot(client, async () => {
        const { rows: [{ id }] } = await client.query('SELECT pg_export_snapshot() AS id')
        await runTool('pg_dump', ['-d', database, '-Fc', `--snapshot=${id}`], { url, container, output: unproven })
        return fingerprint(client)
      }),
    )
    const scratch = `stp_restore_check_${randomBytes(6).toString('hex')}`
    await restoreInto({ url, file: unproven, database: scratch, container, expected: contents })
    await connected(url, (client) => client.query(`DROP DATABASE ${quoted(scratch)} WITH (FORCE)`))

    await writeFile(manifestOf(file), `${JSON.stringify({ database, createdAt, contents }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(unproven, file)
    const deleted = await deleteOld(dir, prefix, keep)
    const rows = Object.values(contents).reduce((sum, t) => sum + Number(t.rows), 0)
    return { file, tables: Object.keys(contents).length, rows, deleted }
  } catch (err) {
    await rm(unproven, { force: true })
    throw err
  }
}

/** Only files this module named, for the same database; anything else in the folder is left alone. */
async function deleteOld(dir, prefix, keep) {
  const ours = (await readdir(dir))
    .filter((name) => name.startsWith(prefix) && /^\d{8}T\d{6}Z\.dump$/.test(name.slice(prefix.length)))
    .sort()
  const old = ours.slice(0, -keep)
  for (const name of old) {
    await rm(join(dir, name))
    await rm(join(dir, manifestOf(name)), { force: true })
  }
  return old
}

/**
 * Restore a backup into a new database on the same server, and check it. Existing databases are
 * never written to: switching over is a change of DATABASE_URL, and undone the same way.
 */
export async function restoreBackup({ url, file, to, container }) {
  let manifest
  try {
    manifest = JSON.parse(await readFile(manifestOf(file), 'utf8'))
  } catch (err) {
    throw new Error(`Cannot read ${manifestOf(file)}, which is kept beside the backup and says what it holds`, { cause: err })
  }
  const taken = await connected(url, (client) => client.query('SELECT 1 FROM pg_database WHERE datname = $1', [to]))
  if (taken.rows.length > 0) throw new Error(`Database ${to} already exists: choose another name`)
  await restoreInto({ url, file, database: to, container, expected: manifest.contents })
  return { database: to, createdAt: manifest.createdAt, tables: Object.keys(manifest.contents).length }
}
