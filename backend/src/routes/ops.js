import path from 'node:path'
import { Router } from 'express'
import { z } from 'zod'
import { diagnoseOpsBreak } from '../agents/opsAgent.js'
import { LlmValidationError, LlmTimeoutError } from '../agents/llmJson.js'
import { validate } from '../middleware/validate.js'
import { httpError } from '../middleware/errors.js'
import { memoryBreakStore, postgresBreakStore } from '../stores/breakStore.js'
import { archiveDir as defaultArchiveDir, exportParquet } from '../archive/parquet.js'
import { archiveBody } from '../schemas/requests.js'
import { listDailyRuns } from '../daily/dailyRun.js'
import { settleExecution } from '../pipeline/settleExecution.js'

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
 * Approving executes nothing: it records that a human accepted the proposed action, and
 * carrying it out is still that human's job. Once done, `/breaks/:id/retry` settles the failed
 * fill again. Breaks live in Postgres, or in this process's memory when there is none.
 */
export function opsRouter({ pg = null, scheduler = null, archiveDir = defaultArchiveDir() } = {}) {
  const router = Router()
  let archiving = false
  const breaks = pg ? postgresBreakStore(pg) : memoryBreakStore()

  router.get('/breaks', async (req, res, next) => {
    try {
      res.json({ breaks: await breaks.list() })
    } catch (err) {
      next(err)
    }
  })

  router.post('/breaks', validate(reportBreakBody), async (req, res, next) => {
    const reported = req.body
    try {
      // Checked first so a duplicate does not cost a model call; `create` checks again.
      await breaks.assertNew(reported.id)
      const diagnosis = await diagnoseOpsBreak(reported)
      res.status(201).json(await breaks.create({ ...reported, diagnosis }))
    } catch (err) {
      if (err instanceof LlmTimeoutError) return res.status(504).json({ error: err.message, kind: 'llm_timeout' })
      if (err instanceof LlmValidationError) {
        return res.status(502).json({ error: err.message, kind: 'llm_validation_failed' })
      }
      next(err)
    }
  })

  router.post('/breaks/:id/decision', validate(decideBreakBody), async (req, res, next) => {
    try {
      res.json(await breaks.decide(req.params.id, req.body))
    } catch (err) {
      next(err)
    }
  })

  router.post('/breaks/:id/retry', async (req, res, next) => {
    try {
      const record = await breaks.get(req.params.id)
      if (!record.executionId) {
        throw httpError(409, `Break ${record.id} has no failed settlement to retry`, { kind: 'not_retryable' })
      }
      if (record.status !== 'APPROVED') {
        throw httpError(409, `Break ${record.id} must be approved before a retry`, { kind: 'not_approved' })
      }
      const { status } = await settleExecution({ pg }, record.executionId, { retry: true })
      res.json({ settlement: status, break: await breaks.get(record.id) })
    } catch (err) {
      next(err)
    }
  })

  router.get('/daily-runs', async (req, res, next) => {
    try {
      res.json({ runs: pg ? await listDailyRuns(pg) : [] })
    } catch (err) {
      next(err)
    }
  })

  router.post('/daily-runs', async (req, res, next) => {
    try {
      if (!scheduler) throw httpError(503, 'The daily close needs Postgres: set DATABASE_URL and restart the backend', { kind: 'unavailable' })
      res.json({ run: await scheduler.runNow() })
    } catch (err) {
      next(err)
    }
  })

  router.post('/archive', validate(archiveBody), async (req, res, next) => {
    const { from, to } = req.body
    try {
      if (!pg) throw httpError(503, 'The archive needs Postgres: set DATABASE_URL and restart the backend', { kind: 'unavailable' })
      // One at a time: each export holds a pool connection that orders also need.
      if (archiving) throw httpError(409, 'An archive export is already running', { kind: 'already_running' })
      archiving = true
      try {
        const files = await exportParquet({ pg, dir: archiveDir, from, to })
        res.json({
          from, to,
          files: files.map(({ dataset, day, rows, file }) => ({
            dataset, day, rows, file: path.relative(archiveDir, file).replaceAll('\\', '/'),
          })),
        })
      } finally {
        archiving = false
      }
    } catch (err) {
      next(err)
    }
  })

  return router
}
