/**
 * Can Node talk to KDB-X well enough to build on? Phase D of docs/kdb-roadmap.md.
 *
 *   npm ci && npm run check
 *
 * Needs KDB-X installed with your own licence key: in WSL on Windows, directly on Linux or macOS.
 * It starts its own q, on loopback only and with a password made up for the run, and stops it
 * again. Nothing is saved, and no other q process is touched.
 *
 *   KDB_PORT    port to use, 5010 by default; must be free
 *   Q_BIN       path to q, when it is not on the PATH or in ~/.kx/bin
 *   WSL_DISTRO  WSL distribution, when it is not the default one
 *
 * Exits with 0 for go, 1 for stop, and 2 when the test could not run, which decides nothing.
 */
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { deepStrictEqual as same, ok } from 'node:assert/strict'
import { connect as openSocket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import Long from 'long'
import nodeq from 'node-q'

const PORT = Number(process.env.KDB_PORT ?? 5010)
const USER = 'stp'
const PASSWORD = randomBytes(18).toString('hex')
const START_MS = 20_000
const ANSWER_MS = 5_000

/** The test cannot be carried out, as opposed to a check that fails. */
class CannotRun extends Error {}

const within = (promise, ms, what) =>
  Promise.race([promise, sleep(ms, null, { ref: false }).then(() => { throw new Error(`${what}: no answer in ${ms / 1000} s`) })])

/** Whether anything listens on the port. */
const listening = () => new Promise((resolve) => {
  const socket = openSocket(PORT, '127.0.0.1', () => { socket.destroy(); resolve(true) })
  socket.once('error', () => resolve(false))
})

// --- q ----------------------------------------------------------------------------------

// The password arrives on stdin, so it never appears in a process list. q then inherits stdin,
// and leaves when it closes, so it cannot outlive this script.
const LAUNCH = `
read -r login
file=$(mktemp)
trap 'rm -f "$file"' EXIT
printf '%s\\n' "$login" > "$file"
PATH="$HOME/.kx/bin:$PATH"
bin=$1
command -v "$bin" > /dev/null || exit 127
"$bin" -p "127.0.0.1:$2" -U "$file"
`

/** Start q and wait until it listens. Its output holds the licence holder's email, so it is never shown. */
async function startQ() {
  const bash = ['bash', '-lic', LAUNCH, 'bash', process.env.Q_BIN ?? 'q', String(PORT)]
  const distro = process.env.WSL_DISTRO ? ['-d', process.env.WSL_DISTRO] : []
  const [command, ...args] = process.platform === 'win32' ? ['wsl.exe', ...distro, '--exec', ...bash] : bash
  const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'] })
  const exited = new Promise((resolve) => {
    child.once('error', () => resolve(127))
    child.once('exit', (code) => resolve(code))
  })
  let exitCode
  exited.then((code) => { exitCode = code })
  child.stdin.on('error', () => {}) // q may be gone already
  child.stdin.write(`${USER}:${PASSWORD}\n`)

  const stop = async () => {
    child.stdin.end('exit 0\n')
    await within(exited, ANSWER_MS, 'stopping q')
    // Windows goes on accepting connections for WSL's port for a moment after q has left it.
    for (const deadline = Date.now() + ANSWER_MS; Date.now() < deadline && (await listening());) await sleep(50)
  }
  for (const deadline = Date.now() + START_MS; Date.now() < deadline; await sleep(200)) {
    if (exitCode === 127) throw new CannotRun('q was not found. Install KDB-X, or set Q_BIN to its path')
    if (exitCode !== undefined) throw new CannotRun(`q stopped at once (exit code ${exitCode}). Run q by hand to see why; a missing or expired licence is the usual reason`)
    if (await listening()) return { stop }
  }
  await stop().catch(() => child.kill())
  throw new CannotRun(`q started, but did not listen on port ${PORT} within ${START_MS / 1000} s`)
}

// --- the client -------------------------------------------------------------------------

function connect({ password = PASSWORD } = {}) {
  const opening = new Promise((resolve, reject) => {
    // Longs as Long objects: a JavaScript number is not exact beyond 2^53.
    nodeq.connect({ host: '127.0.0.1', port: PORT, user: USER, password, long2number: false }, (err, con) => {
      if (err) return reject(err)
      con.on('error', () => {}) // unhandled, a dropped connection would end the process
      return resolve(con)
    })
  })
  return within(opening, ANSWER_MS, 'connecting')
}

const close = (con) => new Promise((resolve) => { con.close(resolve) })

/** Run q code, or call a q function with arguments, which travel as values and never as code. */
function ask(con, code, ...args) {
  const answer = new Promise((resolve, reject) => {
    con.k(code, ...args, (err, result) => (err ? reject(err) : resolve(result)))
  })
  return within(answer, ANSWER_MS, code.slice(0, 40))
}

// --- sample data ------------------------------------------------------------------------

const NULL_LONG = Long.MIN_VALUE // how q spells a missing long or timestamp
const EPOCH_MS = Date.UTC(2000, 0, 1) // where q's timestamps start
/** Nanoseconds since q's epoch, so nothing is lost to a Date's milliseconds. */
const nanos = (date, extra = 0) => Long.fromNumber(date.getTime() - EPOCH_MS).multiply(1_000_000).add(extra)

const START = new Date('2026-01-05T15:00:00.123Z')
const BEYOND_2_53 = Long.fromString('9007199254740993')
const SYMBOLS = ['AAPL', 'BRK.B', '^GSPC', 'ES=F', 'Zürich']
const ROWS = Array.from({ length: 1000 }, (_, i) => ({
  id: randomUUID(),
  sym: SYMBOLS[i % SYMBOLS.length],
  ns: i === 999 ? null : nanos(START, i),
  price: 100 + i / 7,
  arrival: i % 10 === 0 ? null : 100.25,
  seq: i === 998 ? null : BEYOND_2_53.add(i),
}))

const CREATE = 'ctFill:([id:`guid$()] sym:`symbol$(); ts:`timestamp$(); price:`float$(); arrival:`float$(); seq:`long$())'
const APPEND = '{[i;s;t;p;a;n] `ctFill upsert flip `id`sym`ts`price`arrival`seq!(i;s;"p"$t;p;a;n); count ctFill}'
const append = (con) => ask(
  con, APPEND,
  nodeq.guids(ROWS.map((r) => r.id)),
  nodeq.symbols(ROWS.map((r) => r.sym)),
  // The client refuses null inside a list, so a missing value is sent as q's own null.
  nodeq.longs(ROWS.map((r) => r.ns ?? NULL_LONG)),
  nodeq.floats(ROWS.map((r) => r.price)),
  nodeq.floats(ROWS.map((r) => r.arrival ?? NaN)),
  nodeq.longs(ROWS.map((r) => r.seq ?? NULL_LONG)),
)
const text = (value) => (value == null ? null : String(value))

// --- checks -----------------------------------------------------------------------------

const CHECKS = [
  ['connects with a password', async (state) => {
    state.con = await connect()
  }],

  ['refuses a wrong password', async () => {
    const con = await connect({ password: 'wrong' }).catch(() => null)
    if (con) await close(con)
    ok(!con, 'q let a wrong password in')
  }],

  ['writes a batch of 1,000 rows, and storing it twice keeps one copy', async ({ con }) => {
    await ask(con, CREATE)
    same(Number(await append(con)), 1000)
    same(Number(await append(con)), 1000)
  }],

  ['stores each column as the type it should be', async ({ con }) => {
    same([...(await ask(con, 'exec t from 0!meta ctFill'))].join(''), 'gspffj')
  }],

  ['returns symbols, 64-bit integers, nulls and nanoseconds unchanged', async ({ con }) => {
    const rows = await ask(con, '0!select id, sym, ns:"j"$ts, price, arrival, seq from ctFill')
    same(
      rows.map((r) => ({ ...r, ns: text(r.ns), seq: text(r.seq) })),
      ROWS.map((r) => ({ ...r, ns: text(r.ns), seq: text(r.seq) })),
    )
  }],

  ['sees missing values as null inside q', async ({ con }) => {
    const counts = await ask(con, 'exec (sum null ts; sum null arrival; sum null seq; sum null sym) from ctFill')
    same(counts.map(Number), [1, 100, 1, 0])
  }],

  // Reading only. The client's own timestamp() is some nanoseconds out when writing, as it goes
  // through a double, so times are sent as longs here and must be in the platform too.
  ['reads a timestamp as the right Date', async ({ con }) => {
    same(await ask(con, '{[t] "p"$t}', nodeq.long(nanos(START))), START)
  }],

  ['runs a query with parameters', async ({ con }) => {
    const query = '{[s;a;b] exec price from ctFill where sym=s, ts within "p"$(a;b)}'
    const prices = await ask(con, query, nodeq.symbol('BRK.B'), nodeq.long(nanos(START)), nodeq.long(nanos(START, 20)))
    same(prices, ROWS.slice(0, 21).filter((r) => r.sym === 'BRK.B').map((r) => r.price))
  }],

  ['treats a parameter that looks like code as text', async ({ con }) => {
    const hostile = '`AAPL; delete from `ctFill; "'
    same(Number(await ask(con, '{[s] count select from ctFill where sym=s}', nodeq.symbol(hostile))), 0)
    same(Number(await ask(con, 'count ctFill')), 1000)
  }],

  ['joins each fill to the latest quote, within the same millisecond', async ({ con }) => {
    const join = '{[s;qt;b;ft] quo:([] sym:count[qt]#s; ts:"p"$qt; bid:b); '
      + 'aj[`sym`ts; ([] sym:count[ft]#s; ts:"p"$ft); quo]`bid}'
    const at = (...extras) => nodeq.longs(extras.map((n) => nanos(START, n)))
    same(await ask(con, join, nodeq.symbol('AAPL'), at(100, 200), nodeq.floats([1, 2]), at(50, 100, 199, 200)), [null, 1, 1, 2])
  }],

  ['reports a q error, and the connection still works', async ({ con }) => {
    const err = await ask(con, '1+`a').then(() => null, (e) => e)
    ok(err && /type/.test(err.message), `expected q's type error, got: ${err?.message ?? 'no error'}`)
    same(Number(await ask(con, '1+1')), 2)
  }],

  // Last, as it replaces both the q process and the connection.
  ['reconnects after q restarts', async (state) => {
    const dropped = new Promise((resolve) => { state.con.once('close', resolve) })
    await state.q.stop()
    state.q = null
    await within(dropped, ANSWER_MS, 'noticing that q has gone')
    state.q = await startQ()
    state.con = await connect()
    await ask(state.con, CREATE)
    same(Number(await append(state.con)), 1000)
  }],
]

async function main() {
  // Someone else's process there would be tested, and written to, by mistake.
  if (await listening()) throw new CannotRun(`Port ${PORT} is in use. Set KDB_PORT to a free one`)
  const state = { q: await startQ(), con: null }
  let failed = 0
  try {
    for (const [name, check] of CHECKS) {
      try {
        await check(state)
        console.log(`ok    ${name}`)
      } catch (err) {
        if (err instanceof CannotRun) throw err
        failed++
        console.log(`FAIL  ${name}\n      ${err.message.split('\n').slice(0, 12).join('\n      ')}`)
        if (!state.con) break // nothing else can work
      }
    }
  } finally {
    if (state.con) state.con.close()
    await state.q?.stop().catch((err) => console.error(err.message))
  }
  console.log(failed === 0 ? '\nGO: node-q works with this q.' : `\nSTOP: ${failed} failed. Try pykx next; see phase D of docs/kdb-roadmap.md.`)
  return failed === 0 ? 0 : 1
}

process.exitCode = await main().catch((err) => {
  console.error(`Could not run the test: ${err.message}`)
  return 2
})
