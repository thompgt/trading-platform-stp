import { Router } from 'express'
import { z } from 'zod'
import { diagnoseOpsBreak } from '../agents/opsAgent.js'
import { LlmValidationError, LlmTimeoutError } from '../agents/llmJson.js'
import { validate } from '../middleware/validate.js'
import { httpError } from '../middleware/errors.js'

/** Breaks held at once. Past this the oldest decided one is forgotten; pending ones never are. */
const MAX_BREAKS = 1000

const id = z.string().trim().min(1).max(100)

export const reportBreakBody = z.object({
  id,
  breakType: z.string().trim().min(1).max(100),
  reportedBy: id,
  symbol: z.string().trim().toUpperCase().max(20).optional(),
  side: z.enum(['BUY', 'SELL']).optional(),
  quantity: z.number().int().positive().max(1e9).optional(),
  requiredCashCents: z.number().int().nonnegative().optional(),
  availableCashCents: z.number().int().nonnegative().optional(),
})

export const decideBreakBody = z.object({
  decision: z.enum(['APPROVE', 'REJECT']),
  officerId: id,
  notes: z.string().max(1000).default(''),
})

/**
 * `/api/ops`: settlement and reconciliation breaks, each diagnosed against the runbooks and
 * held for a maker-checker decision.
 *
 * Nothing here executes a remediation. Approving records that a human accepted the proposed
 * action; carrying it out is still that human's job. Breaks live in this process's memory
 * and are lost on restart (persisting them is Phase 6 work).
 */
export function opsRouter() {
  const router = Router()
  const breaks = new Map()

  router.get('/breaks', (req, res) => {
    res.json({ breaks: [...breaks.values()].reverse() })
  })

  router.post('/breaks', validate(reportBreakBody), async (req, res, next) => {
    const reported = req.body
    try {
      if (breaks.has(reported.id)) {
        throw httpError(409, `Break ${reported.id} was already reported`, { kind: 'duplicate_break' })
      }
      makeRoom(breaks)
      const diagnosis = await diagnoseOpsBreak(reported)
      const record = { ...reported, diagnosis, status: 'PENDING_APPROVAL', reportedAt: new Date().toISOString() }
      breaks.set(reported.id, record)
      res.status(201).json(record)
    } catch (err) {
      if (err instanceof LlmTimeoutError) return res.status(504).json({ error: err.message, kind: 'llm_timeout' })
      if (err instanceof LlmValidationError) {
        return res.status(502).json({ error: err.message, kind: 'llm_validation_failed' })
      }
      next(err)
    }
  })

  router.post('/breaks/:id/decision', validate(decideBreakBody), (req, res, next) => {
    try {
      const record = breaks.get(req.params.id)
      if (!record) throw httpError(404, `No break with id ${req.params.id}`, { kind: 'not_found' })
      if (record.status !== 'PENDING_APPROVAL') {
        throw httpError(409, `Break ${record.id} was already ${record.status.toLowerCase()}`, { kind: 'already_decided' })
      }
      const { decision, officerId, notes } = req.body
      // Maker-checker: whoever reported the break cannot also sign it off.
      if (officerId === record.reportedBy) {
        throw httpError(403, 'The officer who reported a break cannot decide it', { kind: 'same_maker_checker' })
      }
      record.status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED'
      record.decision = {
        decision,
        decidedBy: officerId,
        action: record.diagnosis.proposedAction,
        notes,
        decidedAt: new Date().toISOString(),
      }
      res.json(record)
    } catch (err) {
      next(err)
    }
  })

  return router
}

function makeRoom(breaks) {
  if (breaks.size < MAX_BREAKS) return
  for (const [key, b] of breaks) {
    if (b.status !== 'PENDING_APPROVAL') {
      breaks.delete(key)
      return
    }
  }
  throw httpError(429, `${MAX_BREAKS} breaks are awaiting a decision; decide some first`, { kind: 'capacity' })
}
