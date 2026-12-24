import { Router } from 'express'
import {
  loadBars, loadTotalReturnBars, listCachedSymbols,
} from '../data/marketData.js'
import { ingest } from '../data/ingest.js'
import { checkBars } from '../data/quality.js'
import { barsIngestedTotal, marketDataFetchDuration } from '../metrics/registry.js'
import { validate } from '../middleware/validate.js'
import { barsQuery, fetchBarsBody, qualityQuery } from '../schemas/requests.js'
import { httpError } from '../middleware/errors.js'

export function dataRouter(db, { pg = null, fetchData, logger } = {}) {
  const router = Router()

  router.get('/symbols', async (req, res, next) => {
    try {
      const symbols = await listCachedSymbols(db)
      res.json({ symbols })
    } catch (err) {
      next(err)
    }
  })

  router.post('/fetch', validate(fetchBarsBody), async (req, res, next) => {
    const { symbol, period1, period2, interval } = req.body
    const endTimer = marketDataFetchDuration.startTimer({ interval })
    try {
      const { storedBars: count } = await ingest({ db, pg, fetchData, logger }, symbol, { period1, period2, interval })
      endTimer({ outcome: 'success' })
      barsIngestedTotal.inc({ symbol: symbol.toUpperCase(), interval }, count)
      res.json({ symbol: symbol.toUpperCase(), storedBars: count })
    } catch (err) {
      // Recorded too — an upstream that fails slowly is exactly what the latency panel
      // needs to show.
      endTimer({ outcome: 'error' })
      // The provider's own message is a URL, a status line or a parse error against its
      // payload — nothing the caller can act on, and a description of our upstream. Say
      // which symbol failed and log the rest.
      next(
        httpError(502, `Market data provider request failed for ${symbol.toUpperCase()}`, {
          cause: err,
        }),
      )
    }
  })

  router.get('/bars/:symbol', validate(barsQuery, 'query'), async (req, res, next) => {
    try {
      const { adjust, ...range } = req.validatedQuery
      const load = adjust === 'total_return' ? loadTotalReturnBars : loadBars
      const bars = await load(db, req.params.symbol, range)
      res.json({ symbol: req.params.symbol.toUpperCase(), interval: range.interval, adjust, bars })
    } catch (err) {
      next(err)
    }
  })

  router.get('/quality', validate(qualityQuery, 'query'), async (req, res, next) => {
    try {
      const { symbol } = req.validatedQuery
      const symbols = symbol ? [symbol] : (await listCachedSymbols(db, { interval: '1d' })).map((s) => s.symbol)
      const issues = []
      for (const s of symbols) issues.push(...checkBars(s, await loadBars(db, s)))
      res.json({ symbols, issues })
    } catch (err) {
      next(err)
    }
  })

  return router
}
