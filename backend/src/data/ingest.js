import { applyCorporateActions, recordCorporateActions } from '../books/corporateActions.js'
import { registerInstrument } from '../instruments/store.js'
import { DAILY, fetchMarketData, storeBars } from './marketData.js'

/**
 * Download a symbol's bars and store everything the answer says: the bars and dividends, and
 * with Postgres the instrument and its corporate actions.
 *
 * A split restates every earlier price, so when one appears for the first time all the bars held
 * for the symbol are downloaded again: half a series in old shares would read as a crash.
 *
 * @param {object} deps
 * @param {object} deps.db DuckDB
 * @param {object|null} [deps.pg]
 * @param {typeof fetchMarketData} [deps.fetchData]
 * @returns {Promise<{ storedBars: number, restated: boolean }>}
 */
export async function ingest({ db, pg = null, fetchData = fetchMarketData, logger }, symbol, { period1, period2, interval = DAILY }) {
  const fetched = await fetchData(symbol, { period1, period2, interval })
  const ticker = fetched.instrument.symbol
  const held = await db.all('SELECT bar_size, MIN(ts) AS first FROM bars WHERE symbol = ? GROUP BY bar_size', ticker)
  const storedBars = await storeBars(db, fetched.bars, { dividends: fetched.dividends })
  if (!pg) return { storedBars, restated: false }

  await registerInstrument(pg, fetched.instrument)
  const newSplits = await recordCorporateActions(pg, ticker, fetched)
  const stale = newSplits.length === 0 ? [] : held.filter((h) => newSplits.some((s) => new Date(h.first) < new Date(s.exDate)))
  for (const { bar_size: barSize, first } of stale) {
    try {
      const again = await fetchData(ticker, { period1: new Date(first), period2, interval: barSize })
      await storeBars(db, again.bars, { dividends: again.dividends })
    } catch (err) {
      // The provider keeps intraday bars for weeks only. Daily bars price everything, so those must work.
      if (barSize === DAILY) throw err
      logger?.warn('bars from before a split could not be downloaded again', { symbol: ticker, barSize, err })
    }
  }
  await applyCorporateActions({ pg, db }, { symbol: ticker })
  return { storedBars, restated: stale.length > 0 }
}
