/**
 * Test-run guard: no test may open a connection to anything but this machine.
 *
 * The suites mock Groq and never fetch from Yahoo, and that has to stay true by construction
 * rather than by everyone remembering — a test that quietly reaches the internet is flaky in
 * CI, leaks whatever it sends, and on a laptop can spend a real API key. Every TCP connection
 * in Node, `fetch` included, goes through `net.Socket.prototype.connect`, so refusing
 * non-loopback hosts there covers all of them. Loopback stays open for in-process servers
 * (supertest) and a local Postgres.
 */
import net from 'node:net'

const LOOPBACK_NAMES = new Set(['localhost', '::1', '0.0.0.0', '::', '[::1]'])

function isLoopback(host) {
  if (!host) return true
  const name = String(host).toLowerCase()
  return LOOPBACK_NAMES.has(name) || name.startsWith('127.') || name.endsWith('.localhost')
}

/** The host a `connect()` call targets, across Node's overloads. */
function targetHost(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (first && typeof first === 'object') {
    if (first.path) return null // a Unix socket or named pipe is local by definition
    return first.host ?? 'localhost'
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return null // IPC path
  return typeof args[1] === 'string' ? args[1] : 'localhost'
}

export class ExternalNetworkError extends Error {
  constructor(host) {
    super(
      `Test tried to connect to "${host}". Tests may only talk to this machine — ` +
        'mock the client instead (see _setGroqClientForTesting).',
    )
    this.name = 'ExternalNetworkError'
  }
}

const originalConnect = net.Socket.prototype.connect

net.Socket.prototype.connect = function guardedConnect(...args) {
  const host = targetHost(args)
  if (host !== null && !isLoopback(host)) {
    throw new ExternalNetworkError(host)
  }
  return originalConnect.apply(this, args)
}
