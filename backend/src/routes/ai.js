import { Router } from 'express'
import { validate } from '../middleware/validate.js'
import { aiInteractionsQuery } from '../schemas/requests.js'
import { aiInteractionStore } from '../stores/aiInteractionStore.js'

/** `/api/ai`: the record of what the model was asked and answered. */
export function aiRouter({ pg = null } = {}) {
  const router = Router()

  router.get('/interactions', validate(aiInteractionsQuery, 'query'), async (req, res, next) => {
    try {
      if (!pg) return res.status(503).json({ error: 'The AI record needs Postgres: set DATABASE_URL and restart the backend', kind: 'unavailable' })
      return res.json(await aiInteractionStore(pg).list(req.validatedQuery))
    } catch (err) {
      return next(err)
    }
  })

  return router
}
