import { createHash } from 'node:crypto'

/**
 * A deterministic random-number generator (mulberry32) seeded from any string.
 *
 * The platform's promise is that every number on screen can be re-derived from its inputs.
 * A simulation that calls `Math.random()` breaks that: the same order fills at different
 * prices on every run, and a test can only assert "something happened". Seeding from a
 * stable input — an order id — makes each run reproducible while still varying across
 * orders.
 *
 * @param {string} seed
 * @returns {() => number} uniform in [0, 1), like Math.random
 */
export function seededRandom(seed) {
  let state = createHash('sha256').update(String(seed)).digest().readUInt32LE(0)
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
