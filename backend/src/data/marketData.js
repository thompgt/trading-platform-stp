import YahooFinance from 'yahoo-finance2'

const yf = new YahooFinance({ suppressNotices: ['yahooSurvey'] })

/** Bar sizes the platform stores. Yahoo's `1h` is the same thing as `60m`, kept as one. */
export const BAR_SIZES = ['1m', '2m', '5m', '15m', '30m', '60m', '90m', '1d', '1wk', '1mo']
export const DAILY = '1d'

const intraday = (interval) => /\d+m$/.test(interval)

/** Yahoo's instrument types, as the instrument master's asset classes. */
const ASSET_CLASSES = {
  EQUITY: 'EQUITY', ETF: 'ETF', MUTUALFUND: 'FUND', INDEX: 'INDEX', FUTURE: 'FUTURE', CURRENCY: 'FX', CRYPTOCURRENCY: 'CRYPTO',
}

/**
 * Fetch OHLCV bars for a symbol between two dates from Yahoo Finance, with what the same answer
 * says about the instrument and its splits and dividends.
 * Throws if the symbol is invalid or Yahoo returns no data for the range.
 */
export async function fetchMarketData(symbol, { period1, period2, interval = DAILY } = {}) {
  if (!symbol || typeof symbol !== 'string') {
    throw new Error('symbol is required')
  }
  const result = await yf.chart(symbol.toUpperCase(), { period1, period2, interval, events: 'div|split' })
  return parseChart(symbol, result, interval)
}

/** Yahoo's chart answer → `{ bars, instrument, splits, dividends }`. */
export function parseChart(symbol, { quotes = [], meta = {}, events = {} }, interval = DAILY) {
  const ticker = symbol.toUpperCase()
  const offsetMs = (meta.gmtoffset ?? 0) * 1000
  /** The exchange's calendar date, as midnight UTC. */
  const localDay = (date) => new Date(Math.floor((new Date(date).getTime() + offsetMs) / 86_400_000) * 86_400_000)

  const bars = quotes
    .filter((q) => q.open != null && q.high != null && q.low != null && q.close != null)
    .map((q) => ({
      symbol: ticker,
      barSize: interval,
      // Yahoo stamps a daily bar with the open, or with the current time while the session is
      // running. Keyed by date, a refresh replaces the day instead of adding a second bar to it.
      ts: intraday(interval) ? new Date(q.date) : localDay(q.date),
      open: q.open,
      high: q.high,
      low: q.low,
      close: q.close,
      volume: q.volume ?? 0,
    }))
  if (bars.length === 0) throw new Error(`No data returned for ${symbol}`)

  const isoDay = (date) => localDay(date).toISOString().slice(0, 10)
  return {
    bars,
    instrument: {
      symbol: ticker,
      name: meta.longName || meta.shortName || ticker,
      assetClass: ASSET_CLASSES[meta.instrumentType] ?? 'EQUITY',
      currency: (meta.currency ?? 'USD').toUpperCase(),
      exchange: meta.exchangeName ?? null,
    },
    splits: Object.values(events?.splits ?? {}).map((e) => ({ exDate: isoDay(e.date), numerator: e.numerator, denominator: e.denominator })),
    dividends: Object.values(events?.dividends ?? {}).map((e) => ({ exDate: isoDay(e.date), amount: e.amount })),
  }
}

// Rows per INSERT statement. A year of daily bars is one statement; a year of 5-minute bars
// is a few hundred rather than tens of thousands. Kept well under any parameter ceiling at
// seven placeholders per row.
const INSERT_CHUNK_SIZE = 500

/**
 * Upsert bars, keyed on symbol, bar size and time, and any dividends that came with them, in one
 * transaction: an ingest that fails halfway leaves no partial range behind.
 */
export async function storeBars(db, bars, { dividends = [] } = {}) {
  if (bars.length === 0) return 0

  await db.transaction(async (tx) => {
    for (let i = 0; i < bars.length; i += INSERT_CHUNK_SIZE) {
      const chunk = bars.slice(i, i + INSERT_CHUNK_SIZE)
      await tx.run(
        `INSERT OR REPLACE INTO bars (symbol, bar_size, ts, open, high, low, close, volume)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        ...chunk.flatMap((b) => [b.symbol, b.barSize ?? DAILY, b.ts, b.open, b.high, b.low, b.close, b.volume]),
      )
    }
    for (const d of dividends) {
      await tx.run('INSERT OR REPLACE INTO dividends VALUES (?, ?::DATE, ?)', bars[0].symbol, d.exDate, d.amount)
    }
  })

  return bars.length
}

/**
 * Load stored bars for a symbol/date range, ordered oldest to newest.
 *
 * `limit` takes the *most recent* N bars in the range, not the first N — a bounded lookback
 * is always "the last N bars", and taking them off the front would silently analyse ancient
 * history. The rows still come back oldest-first, because every indicator expects that.
 *
 * One bar size at a time, daily unless asked otherwise: a series mixing sizes means nothing.
 */
export async function loadBars(db, symbol, { start, end, limit = null, interval = DAILY } = {}) {
  const conditions = ['symbol = ?', 'bar_size = ?']
  const params = [symbol.toUpperCase(), interval]

  if (start) {
    conditions.push('ts >= ?')
    params.push(new Date(start))
  }
  if (end) {
    conditions.push('ts <= ?')
    params.push(new Date(end))
  }

  const where = conditions.join(' AND ')
  const sql =
    limit && Number.isInteger(limit) && limit > 0
      ? `SELECT * FROM (
           SELECT symbol, ts, open, high, low, close, volume FROM bars
           WHERE ${where}
           ORDER BY ts DESC
           LIMIT ${limit}
         ) ORDER BY ts ASC`
      : `SELECT symbol, ts, open, high, low, close, volume FROM bars
         WHERE ${where}
         ORDER BY ts ASC`

  const rows = await db.all(sql, ...params)
  // DuckDB returns BIGINT columns as JS BigInt, which JSON.stringify can't serialize.
  return rows.map((r) => ({ ...r, volume: Number(r.volume) }))
}

/**
 * Prices with dividends reinvested: each close before an ex-date is scaled down by the share of
 * the price that was paid out, so the change between two bars is what a holder actually earned.
 * The latest bar keeps its real price.
 *
 * @param {object[]} bars oldest first
 * @param {Array<{ exDate: string, amount: number }>} dividends
 */
export function totalReturnBars(bars, dividends) {
  const byDate = [...dividends].sort((a, b) => b.exDate.localeCompare(a.exDate))
  const out = new Array(bars.length)
  let factor = 1
  let next = 0
  for (let i = bars.length - 1; i >= 0; i--) {
    const day = new Date(bars[i].ts).toISOString().slice(0, 10)
    // Every dividend that went ex after this bar and not after the one that follows it.
    while (next < byDate.length && byDate[next].exDate > day) {
      if (i < bars.length - 1) factor *= 1 - byDate[next].amount / bars[i].close
      next++
    }
    const { open, high, low, close } = bars[i]
    out[i] = { ...bars[i], open: open * factor, high: high * factor, low: low * factor, close: close * factor }
  }
  return out
}

export async function loadDividends(db, symbol) {
  const rows = await db.all(
    'SELECT ex_date::VARCHAR AS ex_date, amount FROM dividends WHERE symbol = ? ORDER BY ex_date', symbol.toUpperCase(),
  )
  return rows.map((r) => ({ exDate: r.ex_date, amount: r.amount }))
}

/** `loadBars`, adjusted for dividends. */
export async function loadTotalReturnBars(db, symbol, options) {
  const [bars, dividends] = await Promise.all([loadBars(db, symbol, options), loadDividends(db, symbol)])
  return totalReturnBars(bars, dividends)
}

/**
 * Latest stored timestamp and bar count per symbol — a cheap cache key for anything derived
 * from a symbol's daily bars, since new data only ever arrives at the end.
 */
export async function latestBarStamp(db, symbol) {
  const [row] = await db.all(
    `SELECT MAX(ts) AS latest, COUNT(*) AS bar_count FROM bars WHERE symbol = ? AND bar_size = '${DAILY}'`,
    symbol.toUpperCase(),
  )
  if (!row?.latest) return null
  return { latest: new Date(row.latest).toISOString(), barCount: Number(row.bar_count) }
}

/** Every symbol and bar size stored, with its date range and bar count. */
export async function listCachedSymbols(db, { interval = null } = {}) {
  const rows = await db.all(
    `SELECT symbol, bar_size, MIN(ts) AS start, MAX(ts) AS end, COUNT(*) AS bar_count
       FROM bars ${interval ? 'WHERE bar_size = ?' : ''}
      GROUP BY symbol, bar_size
      ORDER BY symbol, bar_size`,
    ...(interval ? [interval] : []),
  )
  return rows.map((r) => ({ ...r, bar_count: Number(r.bar_count) }))
}

/**
 * The most recent bar held for a symbol, or null. A day's daily bar wins over its intraday ones:
 * it carries the official close and the whole day's volume.
 */
export async function lastBar(db, symbol) {
  if (!db) return null
  const [bar] = await db.all(
    `SELECT bar_size, ts, high, low, close, volume FROM bars WHERE symbol = ?
      ORDER BY date_trunc('day', ts) DESC, bar_size = '${DAILY}' DESC, ts DESC LIMIT 1`,
    symbol.toUpperCase(),
  )
  return bar ? { barSize: bar.bar_size, ts: new Date(bar.ts), high: bar.high, low: bar.low, close: bar.close, volume: Number(bar.volume) } : null
}
