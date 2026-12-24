/**
 * Post-trade API — run the settlement procedure and read what it produced.
 *
 * The route layer is thin on purpose: it validates input, calls
 * `runSettlementProcedure`, keeps the result, and serves views of it. No settlement logic
 * lives here, so the procedure can be run from a test, a scheduler or a CLI without going
 * through HTTP.
 *
 * Runs are kept in Postgres. Without one they are held in memory, bounded and lost on restart;
 * the procedure is deterministic, so a lost run can be recreated by re-posting the request.
 */
import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { runSettlementProcedure } from '../posttrade/procedure.js'
import { renderSettlementReport } from '../posttrade/report.js'
import { getSessionExecutions } from './simulation.js'
import { memoryRunStore, postgresRunStore } from '../stores/settlementRunStore.js'
import { validate } from '../middleware/validate.js'
import { settlementRunBody } from '../schemas/requests.js'
import { badRequest, httpError } from '../middleware/errors.js'
import {
  settlementProcedureDuration,
  settlementReportsRenderedTotal,
  recordSettlementRun,
} from '../metrics/registry.js'

export { _resetSettlementRunsForTesting } from '../stores/settlementRunStore.js'

export function settlementRouter({ pg = null } = {}) {
  const router = Router()
  const runs = pg ? postgresRunStore(pg) : memoryRunStore()

  async function getRun(id) {
    const run = await runs.get(id)
    if (!run) throw httpError(404, `Unknown settlement run: ${id}`)
    return run
  }

  /**
   * Run the procedure.
   *
   * Fills come either straight from the request or from a replay session — the same code
   * path either way, which is the point: the paper-trading sandbox settles through exactly
   * the pipeline a live desk would.
   */
  router.post('/run', validate(settlementRunBody), async (req, res, next) => {
    const {
      sessionId = null,
      symbol: bodySymbol,
      fills: bodyFills,
      startingCash: bodyStartingCash,
      valuationDate = null,
      confirmDiscrepancies = {},
      failedTradeIds = [],
      custodianDiscrepancies = {},
    } = req.body

    let symbol = bodySymbol
    let fills = bodyFills
    let startingCash = bodyStartingCash

    if (sessionId) {
      const session = getSessionExecutions(sessionId)
      if (!session) {
        return res.status(404).json({ error: `Unknown simulation session: ${sessionId}` })
      }
      symbol = symbol ?? session.symbol
      fills = fills ?? session.fills
      startingCash = startingCash ?? session.startingCash
    }

    if (!symbol) {
      return res.status(400).json({ error: 'symbol is required (or a sessionId to take it from)' })
    }
    if (!Array.isArray(fills)) {
      return res.status(400).json({ error: 'fills must be an array (or supply a sessionId)' })
    }

    const endTimer = settlementProcedureDuration.startTimer({ symbol: String(symbol).toUpperCase() })
    let result
    try {
      result = runSettlementProcedure({
        symbol,
        fills,
        startingCash: startingCash ?? 0,
        valuationDate,
        confirmDiscrepancies,
        failedTradeIds,
        custodianDiscrepancies,
      })
    } catch (err) {
      endTimer()
      // The procedure only throws on inputs it will not accept, with wording written for
      // the caller ('runSettlementProcedure requires a symbol'), so the message is passed
      // through deliberately as a 400 rather than reflected raw off whatever was thrown.
      return next(badRequest(err.message, { cause: err }))
    }
    endTimer()

    // The run id is minted here, never taken from the request. A caller-supplied id let one
    // request overwrite another's stored report, and even the procedure's own default
    // (STL-{ticker}-{asOf}) collides for two fill batches on the same symbol and date — so
    // the readable part is kept and a random suffix makes it unique per run.
    result.runId = `${result.runId}-${randomUUID().slice(0, 8)}`
    try {
      await runs.save({ result, sessionId })
    } catch (err) {
      return next(err)
    }
    recordSettlementRun(result.symbol, result)

    res.json(result)
  })

  /** Stored runs, newest work last — enough to find a run id. */
  router.get('/runs', async (req, res, next) => {
    try {
      res.json({ runs: await runs.list() })
    } catch (err) {
      next(err)
    }
  })

  router.get('/:runId', async (req, res, next) => {
    try {
      res.json(await getRun(req.params.runId))
    } catch (err) {
      next(err)
    }
  })

  /** The cash ledger, trial balance and account balances — the accounting view. */
  router.get('/:runId/ledger', async (req, res, next) => {
    try {
      const result = await getRun(req.params.runId)
      res.json({
        runId: result.runId,
        symbol: result.symbol,
        valuationDate: result.valuationDate,
        cash: result.ledger.cash,
        balances: result.ledger.balances,
        trialBalance: result.ledger.trialBalance,
        entries: result.ledger.entries,
        positions: result.positions,
      })
    } catch (err) {
      next(err)
    }
  })

  /** Everything a human has to look at, in one place — the ops queue. */
  router.get('/:runId/breaks', async (req, res, next) => {
    try {
      const result = await getRun(req.params.runId)
      res.json({
        runId: result.runId,
        symbol: result.symbol,
        exceptions: result.exceptions,
        fails: result.fails,
        reconciliation: {
          reconciled: result.reconciliation.reconciled,
          breaks: result.reconciliation.breaks,
        },
      })
    } catch (err) {
      next(err)
    }
  })

  /** The settlement report as a PDF. */
  router.get('/:runId/report.pdf', async (req, res, next) => {
    try {
      const result = await getRun(req.params.runId)
      const pdf = renderSettlementReport(result)
      settlementReportsRenderedTotal.inc({ symbol: result.symbol })

      res.setHeader('Content-Type', 'application/pdf')
      res.setHeader('Content-Length', pdf.length)
      // `inline` so a browser previews it; the filename still applies on download.
      res.setHeader('Content-Disposition', `inline; filename="${result.runId}.pdf"`)
      res.send(pdf)
    } catch (err) {
      next(err)
    }
  })

  /** Delete a run. */
  router.delete('/:runId', async (req, res, next) => {
    try {
      if (!(await runs.delete(req.params.runId))) {
        return res.status(404).json({ error: `Unknown settlement run: ${req.params.runId}` })
      }
      return res.json({ runId: req.params.runId, deleted: true })
    } catch (err) {
      return next(err)
    }
  })

  return router
}
