import { describe, it, expect, beforeEach, vi } from 'vitest'
import { openDatabase, initSchema } from '../src/db/duckdb.js'
import {
  storeBars, loadBars, lastBar, parseChart, totalReturnBars, loadTotalReturnBars, listCachedSymbols,
} from '../src/data/marketData.js'
import { checkBars } from '../src/data/quality.js'

/** Record every statement run inside a transaction, optionally failing the inserts. */
function spyOnTransactions(db, { failInserts = false } = {}) {
  const statements = []
  const real = db.transaction
  vi.spyOn(db, 'transaction').mockImplementation((fn) =>
    real((tx) => fn({ ...tx, run: async (sql, ...params) => {
      statements.push(sql)
      if (failInserts) throw new Error('disk full')
      return tx.run(sql, ...params)
    } })),
  )
  return statements
}

function bars(symbol, count, { startClose = 100 } = {}) {
  const start = new Date('2024-01-01T00:00:00.000Z')
  return Array.from({ length: count }, (_, i) => {
    const ts = new Date(start.getTime() + i * 60_000)
    const close = startClose + i
    return { symbol, ts, open: close, high: close + 1, low: close - 1, close, volume: 1000 + i }
  })
}

describe('storeBars', () => {
  let db

  beforeEach(async () => {
    db = openDatabase(':memory:')
    await initSchema(db)
  })

  it('round-trips every row', async () => {
    const written = await storeBars(db, bars('AAA', 10))
    expect(written).toBe(10)

    const loaded = await loadBars(db, 'AAA')
    expect(loaded).toHaveLength(10)
    expect(loaded[0].close).toBe(100)
    expect(loaded[9].close).toBe(109)
  })

  it('writes in batches rather than one statement per row', async () => {
    const statements = spyOnTransactions(db)
    expect(await storeBars(db, bars('BIG', 1200))).toBe(1200)
    expect(statements).toHaveLength(3) // 500 + 500 + 200

    const loaded = await loadBars(db, 'BIG')
    expect(loaded).toHaveLength(1200)
    expect(loaded.at(-1).close).toBe(100 + 1199)
  })

  it('stays idempotent on an overlapping re-fetch', async () => {
    await storeBars(db, bars('AAA', 10))
    // Same keys, different values — INSERT OR REPLACE, so 10 rows with the new closes.
    await storeBars(db, bars('AAA', 10, { startClose: 500 }))

    const loaded = await loadBars(db, 'AAA')
    expect(loaded).toHaveLength(10)
    expect(loaded[0].close).toBe(500)
  })

  it('does nothing, and opens no transaction, for an empty batch', async () => {
    const spy = vi.spyOn(db, 'transaction')
    expect(await storeBars(db, [])).toBe(0)
    expect(spy).not.toHaveBeenCalled()
  })

  it('rolls back rather than leaving a half-written range behind', async () => {
    await storeBars(db, bars('AAA', 5))

    spyOnTransactions(db, { failInserts: true })
    await expect(storeBars(db, bars('AAA', 600, { startClose: 900 }))).rejects.toThrow('disk full')
    vi.restoreAllMocks()

    const loaded = await loadBars(db, 'AAA')
    expect(loaded).toHaveLength(5)
    expect(loaded[0].close).toBe(100)
  })

  it('keeps bar sizes apart, even at the same timestamp', async () => {
    const [bar] = bars('AAA', 1)
    await storeBars(db, [{ ...bar, close: 200 }])
    await storeBars(db, [{ ...bar, barSize: '5m', close: 201 }])

    expect((await loadBars(db, 'AAA')).map((b) => b.close)).toEqual([200])
    expect((await loadBars(db, 'AAA', { interval: '5m' })).map((b) => b.close)).toEqual([201])
    expect((await listCachedSymbols(db)).map((s) => s.bar_size)).toEqual(['1d', '5m'])
    expect(await lastBar(db, 'AAA')).toMatchObject({ barSize: '1d', close: 200 })
  })

  it('stores simultaneous downloads without either breaking the other', async () => {
    const symbols = ['A', 'B', 'C', 'D', 'E']
    await Promise.all(symbols.map((s) => storeBars(db, bars(s, 700))))
    for (const s of symbols) expect(await loadBars(db, s)).toHaveLength(700)
  })

  it('lets a transaction through after one that failed', async () => {
    const failed = db.transaction(async () => { throw new Error('nope') })
    const stored = storeBars(db, bars('AAA', 3))
    await expect(failed).rejects.toThrow('nope')
    expect(await stored).toBe(3)
  })
})

describe('initSchema on a database from before bars had a size', () => {
  it('works out each day\'s bar size, and is safe to run again', async () => {
    const db = openDatabase(':memory:')
    await db.run(`CREATE TABLE bars (symbol VARCHAR, ts TIMESTAMP, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume BIGINT, PRIMARY KEY (symbol, ts))`)
    await db.run(`INSERT INTO bars VALUES
      ('X', '2026-01-05 14:30', 1, 1, 1, 10, 5), ('X', '2026-01-06 14:30', 1, 1, 1, 11, 5),
      ('X', '2026-01-07 14:30', 1, 1, 1, 12, 5), ('X', '2026-01-07 14:35', 1, 1, 1, 13, 5), ('X', '2026-01-07 14:40', 1, 1, 1, 14, 5)`)
    await initSchema(db)
    await initSchema(db)
    const daily = await loadBars(db, 'X')
    expect(daily.map((b) => [b.ts.toISOString(), b.close])).toEqual([
      ['2026-01-05T00:00:00.000Z', 10], ['2026-01-06T00:00:00.000Z', 11],
    ])
    expect((await loadBars(db, 'X', { interval: '5m' })).map((b) => b.close)).toEqual([12, 13, 14])
  })
})

describe('parseChart', () => {
  const quote = (date, close) => ({ date: new Date(date), open: close, high: close, low: close, close, volume: 7 })

  it('keys daily bars by the exchange date, so a bar still forming replaces itself', () => {
    const meta = { gmtoffset: -18_000, instrumentType: 'ETF', longName: 'Fund', currency: 'USD' }
    const morning = parseChart('spy', { meta, quotes: [quote('2026-01-05T15:10:00Z', 1)] })
    const close = parseChart('spy', { meta, quotes: [quote('2026-01-05T21:00:00Z', 2)] })
    expect(morning.bars[0].ts).toEqual(new Date('2026-01-05T00:00:00Z'))
    expect(close.bars[0].ts).toEqual(morning.bars[0].ts)
    expect(morning.instrument).toMatchObject({ symbol: 'SPY', name: 'Fund', assetClass: 'ETF' })
    // Sydney opens the evening before, in UTC.
    const sydney = parseChart('BHP.AX', { meta: { gmtoffset: 39_600 }, quotes: [quote('2026-01-04T23:00:00Z', 1)] })
    expect(sydney.bars[0].ts).toEqual(new Date('2026-01-05T00:00:00Z'))
  })

  it('reads splits and dividends, and refuses an answer with no bars', () => {
    const { splits, dividends } = parseChart('X', {
      quotes: [quote('2026-01-05T14:30:00Z', 1)],
      events: {
        splits: [{ date: new Date('2026-02-02T14:30:00Z'), numerator: 4, denominator: 1 }],
        dividends: [{ date: new Date('2026-03-02T14:30:00Z'), amount: 0.5 }],
      },
    })
    expect(splits).toEqual([{ exDate: '2026-02-02', numerator: 4, denominator: 1 }])
    expect(dividends).toEqual([{ exDate: '2026-03-02', amount: 0.5 }])
    expect(() => parseChart('X', { quotes: [] })).toThrow(/No data/)
  })
})

const day = (date, close, extra = {}) => ({ symbol: 'X', ts: new Date(`${date}T00:00:00Z`), open: close, high: close, low: close, close, volume: 1, ...extra })

describe('total-return prices', () => {
  it('turns a price drop on the ex-date into no loss, and leaves the latest price alone', () => {
    const out = totalReturnBars([day('2026-01-05', 100), day('2026-01-06', 98), day('2026-01-07', 98)], [{ exDate: '2026-01-06', amount: 2 }])
    expect(out.map((b) => b.close)).toEqual([98, 98, 98])
  })

  it('compounds several dividends and ignores one after the last bar', () => {
    const out = totalReturnBars([day('2026-01-05', 100), day('2026-01-06', 100), day('2026-01-07', 100)], [
      { exDate: '2026-01-06', amount: 10 }, { exDate: '2026-01-07', amount: 10 }, { exDate: '2026-02-01', amount: 50 },
    ])
    expect(out.map((b) => Math.round(b.close * 1000) / 1000)).toEqual([81, 90, 100])
  })

  it('uses the stored dividends', async () => {
    const db = openDatabase(':memory:')
    await initSchema(db)
    await storeBars(db, [day('2026-01-05', 100), day('2026-01-06', 98)], { dividends: [{ exDate: '2026-01-06', amount: 2 }] })
    expect((await loadTotalReturnBars(db, 'X')).map((b) => b.close)).toEqual([98, 98])
  })

  // The fault this guards against hit about one query in a hundred; this makes 600.
  it('answers many reads at once', async () => {
    const db = openDatabase(':memory:')
    await initSchema(db)
    await storeBars(db, [day('2026-01-05', 100), day('2026-01-06', 98)], { dividends: [{ exDate: '2026-01-06', amount: 2 }] })
    const reads = await Promise.all(Array.from({ length: 300 }, () => loadTotalReturnBars(db, 'X')))
    expect(reads.every((bars) => bars.length === 2)).toBe(true)
  }, 30_000)
})

describe('checkBars', () => {
  const now = new Date('2026-01-09T12:00:00Z')
  const checks = (symbol, list) => checkBars(symbol, list, { now }).map((i) => [i.check, i.severity, i.date])

  it('passes clean data across a weekend and a holiday', () => {
    expect(checks('X', [day('2025-12-31', 10), day('2026-01-02', 10), day('2026-01-05', 10), day('2026-01-06', 10), day('2026-01-07', 10)])).toEqual([])
  })

  it('finds missing days, bad prints, impossible prices and a stale series', () => {
    expect(checks('X', [day('2026-01-05', 10), day('2026-01-07', 10), day('2026-01-08', 10)])).toEqual([['GAP', 'medium', '2026-01-06']])
    expect(checks('X', [day('2026-01-06', 10), day('2026-01-07', 20), day('2026-01-08', 10)])).toEqual([
      ['SPIKE', 'high', '2026-01-07'], ['SPIKE', 'medium', '2026-01-08'],
    ])
    expect(checks('X', [day('2026-01-08', 10, { high: 9 })])).toEqual([['BAD_PRICE', 'high', '2026-01-08']])
    expect(checks('X', [day('2026-01-02', 10)])).toEqual([['STALE', 'medium', '2026-01-02']])
  })

  it('does not expect US sessions from crypto or foreign listings', () => {
    expect(checks('BTC-USD', [day('2026-01-01', 10), day('2026-01-03', 10)])).toEqual([])
    expect(checks('BRK-B', [day('2026-01-05', 10), day('2026-01-08', 10)])).toEqual([['GAP', 'high', '2026-01-06']])
  })
})
