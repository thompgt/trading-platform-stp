import { Router } from 'express'
import { validate } from '../middleware/validate.js'
import { httpError } from '../middleware/errors.js'
import { haltTrading, resumeTrading, tradingStatus } from '../orders/tradingHalt.js'
import { haltTradingBody } from '../schemas/requests.js'

/** Who the record credits, until there are real users. */
const API_ACTOR = 'api'

/** `/api/trading`: the kill switch, and whether the market is open. */
export function tradingRouter({ pg = null } = {}) {
  const router = Router()
  const handle = (fn) => async (req, res, next) => {
    try {
      if (!pg) throw httpError(503, 'Trading needs Postgres: set DATABASE_URL and restart the backend', { kind: 'unavailable' })
      res.json(await fn(req))
    } catch (err) {
      next(err)
    }
  }

  router.get('/', handle(() => tradingStatus(pg)))
  router.post('/halt', validate(haltTradingBody), handle(async (req) => ({ halt: await haltTrading(pg, { actor: API_ACTOR, reason: req.body.reason }) })))
  router.post('/resume', handle(async () => ({ halt: await resumeTrading(pg, { actor: API_ACTOR }) })))
  return router
}
