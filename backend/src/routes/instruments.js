import { Router } from 'express'
import { untradableReason } from '../instruments/instrument.js'
import { createDerivative, listInstruments } from '../instruments/store.js'
import { httpError } from '../middleware/errors.js'
import { validate } from '../middleware/validate.js'
import { marketDate } from '../posttrade/calendar.js'
import { createInstrumentBody, listInstrumentsQuery } from '../schemas/requests.js'

/**
 * `/api/instruments`: what can be traded. Fetching market data adds shares, funds and the rest;
 * options, futures, forwards and CFDs are added here with their terms.
 */
export function instrumentsRouter({ pg = null, quotes = null } = {}) {
  const router = Router()

  router.use((req, res, next) =>
    pg ? next() : res.status(503).json({ error: 'Instruments need Postgres: set DATABASE_URL and restart the backend', kind: 'unavailable' }),
  )

  const describe = async (symbol) => {
    const quote = (await quotes.get([symbol])).get(symbol)
    if (!quote) throw httpError(404, `Unknown symbol ${symbol}`, { kind: 'not_found' })
    const { instrument, price, underlyingPrice, volatility = null, greeks = null, barTs } = quote
    const notTradable = untradableReason(instrument, marketDate())
    return { instrument, quote: { price, underlyingPrice, volatility, greeks, asOf: barTs }, tradable: notTradable == null, notTradable }
  }

  router.get('/', validate(listInstrumentsQuery, 'query'), async (req, res, next) => {
    try {
      res.json({ instruments: await listInstruments(pg, req.validatedQuery) })
    } catch (err) {
      next(err)
    }
  })

  router.post('/', validate(createInstrumentBody), async (req, res, next) => {
    try {
      const { symbol } = await createDerivative(pg, req.body)
      res.status(201).json(await describe(symbol))
    } catch (err) {
      next(err)
    }
  })

  router.get('/:symbol', async (req, res, next) => {
    try {
      res.json(await describe(req.params.symbol.toUpperCase()))
    } catch (err) {
      next(err)
    }
  })

  return router
}
