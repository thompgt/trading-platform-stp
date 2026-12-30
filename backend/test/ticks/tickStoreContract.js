import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const at = (seconds) => new Date(Date.UTC(2026, 0, 5, 15, 0, seconds))
const quote = (seconds, bid, ask, symbol = 'AAPL') => ({ symbol, ts: at(seconds), bid, ask, source: 'synthetic' })
const fill = (executionId, overrides = {}) => ({
  executionId, orderId: 'order-1', symbol: 'AAPL', side: 'BUY', quantity: 100, price: 100.1, arrivalPrice: 100, ts: at(10), ...overrides,
})

/**
 * What every tick store must do. `open` returns an empty store.
 * @param {string} name
 * @param {() => Promise<object>} open
 */
export function describeTickStore(name, open) {
  describe(`tick store: ${name}`, () => {
    let store
    beforeEach(async () => { store = await open() })
    afterEach(() => store.close())

    it('is healthy, and reports nothing while it is empty', async () => {
      expect((await store.health()).status).toBe('healthy')
      expect(await store.costReport()).toEqual([])
      await store.appendQuotes([])
      await store.appendFills([])
    })

    it('measures a buy against its arrival price and the midpoint at each fill', async () => {
      await store.appendQuotes([quote(10, 99.9, 100.1), quote(20, 100.9, 101.1)])
      await store.appendFills([
        fill('a', { quantity: 300, price: 100.2 }),
        fill('b', { quantity: 100, price: 101.4, ts: at(20) }),
      ])
      const [row, ...rest] = await store.costReport()
      expect(rest).toEqual([])
      expect(row).toMatchObject({ orderId: 'order-1', symbol: 'AAPL', side: 'BUY', quantity: 400, quotedQuantity: 400, arrivalPrice: 100, quoteSource: 'synthetic' })
      expect(row.avgPrice).toBeCloseTo(100.5, 9) // (300 × 100.2 + 100 × 101.4) / 400
      expect(row.avgMid).toBeCloseTo(100.25, 9) // (300 × 100 + 100 × 101) / 400
      expect(row.arrivalCostBps).toBeCloseTo(50, 6) // 0.50 on 100
      expect(row.midCostBps).toBeCloseTo((0.25 / 100.25) * 10_000, 6)
    })

    it('counts selling below the midpoint as a cost', async () => {
      await store.appendQuotes([quote(10, 99.9, 100.1)])
      await store.appendFills([fill('a', { side: 'SELL', price: 99.8 })])
      const [row] = await store.costReport()
      expect(row.arrivalCostBps).toBeCloseTo(20, 6)
      expect(row.midCostBps).toBeCloseTo(20, 6)
    })

    it('measures against the VWAP of the bars it traded on, over the fills that have one', async () => {
      await store.appendFills([
        fill('a', { quantity: 300, price: 100.2, vwap: 100 }),
        fill('b', { quantity: 100, price: 101.4, vwap: 102, ts: at(20) }),
        fill('c', { quantity: 50, price: 500, ts: at(30) }),
        fill('d', { orderId: 'order-2', side: 'SELL', price: 99.8, vwap: 100, ts: at(40) }),
        fill('e', { orderId: 'order-3', ts: at(50) }),
      ])
      const [buy, sell, none] = await store.costReport()
      expect(buy).toMatchObject({ quantity: 450, vwapQuantity: 400 })
      expect(buy.avgVwap).toBeCloseTo(100.5, 9) // (300 × 100 + 100 × 102) / 400
      expect(buy.vwapCostBps).toBeCloseTo(0, 6) // paid (300 × 100.2 + 100 × 101.4) / 400 = 100.5 too
      expect(sell.vwapCostBps).toBeCloseTo(20, 6) // sold 0.20 below 100
      expect(none).toMatchObject({ vwapQuantity: 0, avgVwap: null, vwapCostBps: null })
    })

    it('uses the latest quote at or before the fill, for the same symbol, however they arrive', async () => {
      await store.appendFills([fill('a', { ts: at(10) })])
      await store.appendQuotes([quote(11, 500, 501), quote(9, 99, 101), quote(5, 1, 2), quote(10, 700, 701, 'IBM')])
      expect((await store.costReport())[0].avgMid).toBeCloseTo(100, 9)
      await store.appendQuotes([quote(10, 100, 101)])
      expect((await store.costReport())[0].avgMid).toBeCloseTo(100.5, 9)
    })

    it('stores a quote or fill delivered twice only once', async () => {
      const quotes = [quote(10, 99.9, 100.1), quote(10, 99.9, 100.1)]
      const fills = [fill('a'), fill('a')]
      await store.appendQuotes(quotes)
      await store.appendFills(fills)
      const once = await store.costReport()
      await Promise.all([store.appendQuotes(quotes), store.appendFills(fills), store.appendFills(fills)])
      expect(await store.costReport()).toEqual(once)
      expect(once[0].quantity).toBe(100)
    })

    it('gives no cost where there is nothing to measure against', async () => {
      await store.appendQuotes([quote(20, 99.9, 100.1)])
      await store.appendFills([fill('a', { arrivalPrice: null }), fill('b', { arrivalPrice: null, ts: at(20), price: 100.2 })])
      const [row] = await store.costReport()
      expect(row).toMatchObject({ quantity: 200, quotedQuantity: 100, arrivalPrice: null, arrivalCostBps: null })
      expect(row.midCostBps).toBeCloseTo(20, 6) // the quoted fill alone
      await store.appendFills([fill('c', { orderId: 'order-2', symbol: 'IBM' })])
      expect((await store.costReport({ symbol: 'IBM' }))[0]).toMatchObject({ quotedQuantity: 0, avgMid: null, midCostBps: null, quoteSource: null })
    })

    it('reports one order or one symbol, in order of first fill', async () => {
      await store.appendFills([
        fill('c', { orderId: 'order-3', symbol: 'IBM', ts: at(30) }), fill('b', { orderId: 'order-2', ts: at(20) }), fill('a'),
      ])
      const ids = async (filter) => (await store.costReport(filter)).map((r) => r.orderId)
      expect(await ids()).toEqual(['order-1', 'order-2', 'order-3'])
      expect(await ids({ orderId: 'order-2' })).toEqual(['order-2'])
      expect(await ids({ symbol: 'AAPL' })).toEqual(['order-1', 'order-2'])
      expect(await ids({ symbol: "x' OR '1'='1" })).toEqual([])
    })

    it('reports exactly the same figures whatever order the rows came in, at any size', async () => {
      const fills = Array.from({ length: 40 }, (_, i) => fill(`f${i}`, { quantity: 1_000_000 + i, price: 98_765.4321 + i / 7, arrivalPrice: 98_765.1, ts: at(i) }))
      const quotes = fills.map((f, i) => quote(i, f.price - 0.013, f.price + 0.017))
      const other = await open()
      await store.appendQuotes(quotes)
      await store.appendFills(fills)
      await other.appendFills(fills.toReversed())
      await other.appendQuotes(quotes.toReversed())
      expect(await other.costReport()).toEqual(await store.costReport())
      await other.close()
    })

    it('takes more rows than fit in one statement', async () => {
      await store.appendFills(Array.from({ length: 1203 }, (_, i) => fill(`f${i}`, { quantity: 1 })))
      expect((await store.costReport())[0].quantity).toBe(1203)
    })
  })
}
