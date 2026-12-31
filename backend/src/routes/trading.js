import { Router } from 'express'
import { validate } from '../middleware/validate.js'
import { httpError } from '../middleware/errors.js'
import { haltTrading, resumeTrading, tradingStatus } from '../orders/tradingHalt.js'
import { liftRestriction, listRestrictions, restrictSymbol } from '../orders/restrictions.js'
import { haltTradingBody, restrictSymbolBody, restrictedSymbolParam } from '../schemas/requests.js'

/** Who the record credits, until there are real users. */
const API_ACTOR = 'api'

/** `/api/trading`: the kill switch, the restricted list, and whether the market is open. */
export function tradingRouter({ pg = null } = {}) {
  const router = Router()
  const handle = (fn) => async (req, res, next) => {
    try {
      if (!pg) throw httpError(503, 'Trading needs Postgres: set DATABASE_URL and restart the backend', { kind: 'unavailable' })
      res.json(await fn(req, res))
    } catch (err) {
      next(err)
    }
  }

  router.get('/', handle(() => tradingStatus(pg)))
  router.post('/halt', validate(haltTradingBody), handle(async (req) => ({ halt: await haltTrading(pg, { actor: API_ACTOR, reason: req.body.reason }) })))
  router.post('/resume', handle(async () => ({ halt: await resumeTrading(pg, { actor: API_ACTOR }) })))
  router.get('/restrictions', handle(async () => ({ restrictions: await listRestrictions(pg) })))
  router.post('/restrictions', validate(restrictSymbolBody), handle(async (req, res) => {
    const restriction = await restrictSymbol(pg, { ...req.body, actor: API_ACTOR })
    res.status(201)
    return { restriction }
  }))
  router.delete('/restrictions/:symbol', handle(async (req) => {
    const symbol = restrictedSymbolParam.safeParse(req.params.symbol)
    if (!symbol.success) throw httpError(400, symbol.error.issues[0].message, { kind: 'invalid_request' })
    await liftRestriction(pg, { symbol: symbol.data, actor: API_ACTOR })
    return { lifted: symbol.data }
  }))
  return router
}
