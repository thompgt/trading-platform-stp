/**
 * The tick store on QuestDB, over its Postgres protocol. What it must do is described in
 * duckdbTickStore.js, and both give the same figures; what differs is how QuestDB gets there:
 *
 *   - Rows are stored once by its own de-duplication, whose key has to include the time.
 *   - A row written may not be readable yet, so a report first waits for what was written before it.
 *   - It refuses a decimal with too many places instead of rounding it, so they are rounded here.
 *
 * It is a server, so it can be down or stuck. Every call then fails within its timeouts, nothing in
 * the order path is waiting for it, and the pool connects again by itself once it is back. A write
 * that timed out may still have been stored; sending it again is safe.
 */
import pg from 'pg'
import { logger as defaultLogger } from '../lib/logger.js'

// Rows per INSERT. QuestDB takes a while over the first statement of each size: 500 rows needed over two
// seconds, near enough the timeout for a catch-up to fail every time on a slower machine; 100 need half of one.
const CHUNK = 100

const decimal = (value, places) => (value == null ? null : Number(value).toFixed(places))
const iso = (ts) => new Date(ts).toISOString()

/** How far `paid` is above `reference` for a buy, or below it for a sale, in basis points. */
const costBps = (side, paid, reference) =>
  paid == null || reference == null ? null : (side === 'BUY' ? 1 : -1) * (paid / reference - 1) * 10_000

/**
 * @param {object} options
 * @param {string} options.url `postgres://user:pass@host:8812/qdb`
 * @param {number} [options.connectTimeoutMs] longest wait for a connection
 * @param {number} [options.queryTimeoutMs] longest wait for one statement
 * @param {string} [options.tablePrefix] keeps tests that share a server apart
 */
export function createQuestdbTickStore({ url, connectTimeoutMs = 3_000, queryTimeoutMs = 5_000, tablePrefix = 'tick', logger = defaultLogger }) {
  const QUOTES = `${tablePrefix}_quotes`
  const FILLS = `${tablePrefix}_fills`
  const pool = new pg.Pool({ connectionString: url, max: 4, connectionTimeoutMillis: connectTimeoutMs, query_timeout: queryTimeoutMs })
  // An idle connection dropping when the server stops is emitted here, and would end the process.
  pool.on('error', (err) => logger.warn('idle questdb connection dropped', { err }))

  let creating = null
  /** Create the tables on first use, and try again next time if that failed. */
  function ready() {
    creating ??= (async () => {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${QUOTES} (
        ts TIMESTAMP, symbol SYMBOL, bid DECIMAL(18,6), ask DECIMAL(18,6), source SYMBOL
      ) TIMESTAMP(ts) PARTITION BY MONTH WAL DEDUP SKIP KEYS(ts, symbol)`)
      await pool.query(`CREATE TABLE IF NOT EXISTS ${FILLS} (
        ts TIMESTAMP, execution_id VARCHAR, order_id VARCHAR, symbol SYMBOL, side SYMBOL,
        quantity DECIMAL(19,8), price DECIMAL(18,6), arrival_price DECIMAL(18,6), vwap DECIMAL(18,6)
      ) TIMESTAMP(ts) PARTITION BY MONTH WAL DEDUP SKIP KEYS(ts, execution_id)`)
    })().catch((err) => {
      creating = null
      throw err
    })
    return creating
  }

  async function append(table, rows) {
    if (rows.length === 0) return
    await ready()
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK)
      let n = 0
      const values = chunk.map((r) => `(${r.map(() => `$${++n}`).join(', ')})`).join(', ')
      await pool.query(`INSERT INTO ${table} VALUES ${values}`, chunk.flat())
    }
  }

  return {
    appendQuotes: (quotes) =>
      append(QUOTES, quotes.map((q) => [iso(q.ts), q.symbol, decimal(q.bid, 6), decimal(q.ask, 6), q.source])),

    appendFills: (fills) =>
      append(FILLS, fills.map((f) => [
        iso(f.ts), f.executionId, f.orderId, f.symbol, f.side,
        decimal(f.quantity, 8), decimal(f.price, 6), decimal(f.arrivalPrice, 6), decimal(f.vwap, 6),
      ])),

    async costReport({ orderId, symbol } = {}) {
      await ready()
      await Promise.all([QUOTES, FILLS].map((table) => pool.query(`SELECT wait_wal_table('${table}')`)))
      const conditions = []
      const params = []
      if (orderId) conditions.push(`order_id = $${params.push(orderId)}`)
      if (symbol) conditions.push(`symbol = $${params.push(symbol)}`)
      // Totals are exact decimals, turned into doubles only at the end. An ASOF JOIN keeps a fill
      // that has no quote. There is no FILTER here, hence the CASEs.
      const { rows } = await pool.query(
        `WITH fills AS (
           SELECT * FROM ${FILLS} ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
         ), quoted AS (
           SELECT f.ts, f.order_id, f.symbol, f.side, f.quantity, f.price, f.arrival_price, f.vwap,
                  q.bid + q.ask AS both_sides, q.source
             FROM fills f ASOF JOIN ${QUOTES} q ON (symbol)
         )
         SELECT order_id, symbol, side, min(ts) AS first_fill,
                sum(quantity)::double AS quantity,
                sum(quantity * price)::double AS paid,
                max(arrival_price)::double AS arrival_price,
                sum(CASE WHEN source IS NOT NULL THEN quantity END)::double AS quoted_quantity,
                sum(CASE WHEN source IS NOT NULL THEN quantity * price END)::double AS quoted_paid,
                sum(quantity * both_sides)::double AS at_both_sides,
                sum(CASE WHEN vwap IS NOT NULL THEN quantity END)::double AS vwap_quantity,
                sum(CASE WHEN vwap IS NOT NULL THEN quantity * price END)::double AS vwap_paid,
                sum(quantity * vwap)::double AS at_vwap,
                max(source::varchar) AS source
           FROM quoted GROUP BY order_id, symbol, side ORDER BY first_fill, order_id`,
        params,
      )
      return rows.map((r) => {
        const avgPrice = r.paid / r.quantity
        const atMid = r.at_both_sides == null ? null : r.at_both_sides / 2
        return {
          orderId: r.order_id,
          symbol: r.symbol,
          side: r.side,
          quantity: r.quantity,
          avgPrice,
          arrivalPrice: r.arrival_price,
          quotedQuantity: r.quoted_quantity ?? 0,
          avgMid: r.quoted_quantity ? atMid / r.quoted_quantity : null,
          arrivalCostBps: costBps(r.side, avgPrice, r.arrival_price),
          midCostBps: costBps(r.side, r.quoted_paid, atMid),
          vwapQuantity: r.vwap_quantity ?? 0,
          avgVwap: r.vwap_quantity ? r.at_vwap / r.vwap_quantity : null,
          vwapCostBps: costBps(r.side, r.vwap_paid, r.at_vwap),
          quoteSource: r.source,
        }
      })
    },

    async health() {
      try {
        await ready()
        await pool.query(`SELECT 1 FROM ${FILLS} LIMIT 1`)
        return { status: 'healthy', type: 'questdb' }
      } catch (err) {
        return { status: 'unhealthy', type: 'questdb', error: err.message }
      }
    },

    /** Bounded: a stuck server never answers the goodbye, and must not hold up a shutdown. */
    async close() {
      let timer
      await Promise.race([pool.end(), new Promise((resolve) => { timer = setTimeout(resolve, 1_000) })])
      clearTimeout(timer)
    },
  }
}
