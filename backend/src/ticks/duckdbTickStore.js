/**
 * The tick store, on DuckDB: the quotes and fills that the cost of trading is measured from.
 *
 * Nothing here is a record of its own. Postgres holds the fills and the quote each one traded
 * against, so these tables can be dropped at any time and tickWriter.js fills them again.
 *
 * Every tick store has the same five functions, and passes test/ticks/tickStoreContract.js:
 *
 *   appendQuotes(quotes)  [{ symbol, ts, bid, ask, source }], once per symbol and time
 *   appendFills(fills)    [{ executionId, orderId, symbol, side, quantity, price, arrivalPrice, ts,
 *                         vwap }], once per execution id
 *   costReport(filter)    one row per order; see below
 *   health()              { status, type }
 *   close()
 */

// Rows per INSERT: well under any limit on parameters, at eight a row.
const CHUNK = 500

// Decimals, not doubles: their sums do not depend on the order rows were stored in, so a rebuilt
// store gives exactly the same report. A product of the two fits DuckDB's 38 digits, and one
// side is over 18 so that it multiplies them as 128-bit numbers: two of 18 overflow.
const PRICE = 'DECIMAL(18,6)'
const QUANTITY = 'DECIMAL(19,8)'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tick_quotes (
    symbol VARCHAR NOT NULL,
    ts TIMESTAMP NOT NULL,
    bid ${PRICE} NOT NULL,
    ask ${PRICE} NOT NULL,
    source VARCHAR NOT NULL,
    PRIMARY KEY (symbol, ts)
  )`,
  `CREATE TABLE IF NOT EXISTS tick_fills (
    execution_id VARCHAR PRIMARY KEY,
    order_id VARCHAR NOT NULL,
    symbol VARCHAR NOT NULL,
    side VARCHAR NOT NULL,
    quantity ${QUANTITY} NOT NULL,
    price ${PRICE} NOT NULL,
    arrival_price ${PRICE},
    ts TIMESTAMP NOT NULL,
    vwap ${PRICE}
  )`,
  // For tables made before the column was.
  `ALTER TABLE tick_fills ADD COLUMN IF NOT EXISTS vwap ${PRICE}`,
]

/** @param {object} db an open DuckDB handle, which stays the caller's to close */
export function createDuckdbTickStore(db) {
  let creating = null
  /** Create the tables on first use, and try again next time if that failed. */
  function ready() {
    creating ??= (async () => {
      for (const sql of SCHEMA) await db.run(sql)
    })().catch((err) => {
      creating = null
      throw err
    })
    return creating
  }

  async function append(table, rows) {
    if (rows.length === 0) return
    await ready()
    await db.transaction(async (tx) => {
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK)
        await tx.run(
          `INSERT OR IGNORE INTO ${table} VALUES ${chunk.map((r) => `(${r.map(() => '?').join(', ')})`).join(', ')}`,
          ...chunk.flat(),
        )
      }
    })
  }

  return {
    appendQuotes: (quotes) =>
      append('tick_quotes', quotes.map((q) => [q.symbol, q.ts, q.bid, q.ask, q.source])),

    appendFills: (fills) =>
      append('tick_fills', fills.map((f) => [
        f.executionId, f.orderId, f.symbol, f.side, f.quantity, f.price, f.arrivalPrice ?? null, f.ts, f.vwap ?? null,
      ])),

    /**
     * What each order cost to trade, in basis points; positive is worse for the order. Against
     * the arrival price; against the midpoint quoted as each fill happened, the latest quote at or
     * before it; and against the VWAP of the bar each fill traded on.
     *
     * A cost is null when there is nothing to measure it against. `quotedQuantity` and
     * `vwapQuantity` are how much of the order the midpoint and VWAP figures cover.
     *
     * @param {{ orderId?: string, symbol?: string }} [filter]
     * @returns {Promise<Array<{ orderId, symbol, side, quantity, avgPrice, arrivalPrice, quotedQuantity, avgMid, arrivalCostBps, midCostBps, vwapQuantity, avgVwap, vwapCostBps, quoteSource }>>}
     *   in order of first fill
     */
    async costReport({ orderId, symbol } = {}) {
      await ready()
      const conditions = []
      const params = []
      if (orderId) { conditions.push('order_id = ?'); params.push(orderId) }
      if (symbol) { conditions.push('symbol = ?'); params.push(symbol) }
      const rows = await db.all(
        `WITH fills AS (
           SELECT *, CASE side WHEN 'BUY' THEN 1 ELSE -1 END AS sign FROM tick_fills
           ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
         ), quoted AS (
           SELECT f.*, q.bid + q.ask AS both_sides, q.source
             FROM fills f ASOF LEFT JOIN tick_quotes q ON f.symbol = q.symbol AND f.ts >= q.ts
         ), orders AS (
           SELECT order_id, symbol, side, sign, min(ts) AS first_fill,
                  sum(quantity)::DOUBLE AS quantity,
                  sum(quantity * price)::DOUBLE AS paid,
                  max(arrival_price)::DOUBLE AS arrival_price,
                  COALESCE(sum(quantity) FILTER (source IS NOT NULL), 0)::DOUBLE AS quoted_quantity,
                  sum(quantity * price) FILTER (source IS NOT NULL)::DOUBLE AS quoted_paid,
                  sum(quantity * both_sides)::DOUBLE / 2 AS at_mid,
                  COALESCE(sum(quantity) FILTER (vwap IS NOT NULL), 0)::DOUBLE AS vwap_quantity,
                  sum(quantity * price) FILTER (vwap IS NOT NULL)::DOUBLE AS vwap_paid,
                  sum(quantity * vwap)::DOUBLE AS at_vwap,
                  max(source) AS source
             FROM quoted GROUP BY order_id, symbol, side, sign
         )
         SELECT *, paid / quantity AS avg_price,
                CASE WHEN quoted_quantity > 0 THEN at_mid / quoted_quantity END AS avg_mid,
                CASE WHEN vwap_quantity > 0 THEN at_vwap / vwap_quantity END AS avg_vwap,
                sign * (paid / quantity / arrival_price - 1) * 10000 AS arrival_cost_bps,
                sign * (quoted_paid / at_mid - 1) * 10000 AS mid_cost_bps,
                sign * (vwap_paid / at_vwap - 1) * 10000 AS vwap_cost_bps
           FROM orders ORDER BY first_fill, order_id`,
        ...params,
      )
      return rows.map((r) => ({
        orderId: r.order_id,
        symbol: r.symbol,
        side: r.side,
        quantity: r.quantity,
        avgPrice: r.avg_price,
        arrivalPrice: r.arrival_price,
        quotedQuantity: r.quoted_quantity,
        avgMid: r.avg_mid,
        arrivalCostBps: r.arrival_cost_bps,
        midCostBps: r.mid_cost_bps,
        vwapQuantity: r.vwap_quantity,
        avgVwap: r.avg_vwap,
        vwapCostBps: r.vwap_cost_bps,
        quoteSource: r.source,
      }))
    },

    async health() {
      try {
        await ready()
        await db.all('SELECT 1 FROM tick_fills LIMIT 1')
        return { status: 'healthy', type: 'duckdb' }
      } catch (err) {
        return { status: 'unhealthy', type: 'duckdb', error: err.message }
      }
    },

    async close() {},
  }
}
