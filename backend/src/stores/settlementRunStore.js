import { ExpiringStore } from '../lib/expiringStore.js'

const LIST_LIMIT = 500

/** Settlement runs in Postgres: kept until deleted, and visible to every instance. */
export function postgresRunStore(pg) {
  return {
    async save({ result, sessionId }) {
      await pg.query(`INSERT INTO settlement_runs (run_id, session_id, symbol, result) VALUES ($1, $2, $3, $4)`, [
        result.runId,
        sessionId,
        result.symbol,
        JSON.stringify(result),
      ])
    },
    async get(runId) {
      return (await pg.one(`SELECT result FROM settlement_runs WHERE run_id = $1`, [runId]))?.result ?? null
    },
    /** The newest runs, oldest of them first. Reads the summary only, not whole ledgers. */
    async list() {
      const rows = await pg.query(
        `SELECT run_id AS "runId", session_id AS "sessionId", symbol,
                result -> 'valuationDate' AS "valuationDate", result -> 'generatedAt' AS "generatedAt",
                result -> 'summary' AS summary
           FROM settlement_runs ORDER BY created_at DESC LIMIT ${LIST_LIMIT}`,
      )
      return rows.reverse()
    },
    async delete(runId) {
      return (await pg.query(`DELETE FROM settlement_runs WHERE run_id = $1 RETURNING run_id`, [runId])).length > 0
    },
  }
}

// Bounded: a run holds a full ledger, and a loop on POST /run would otherwise grow the process
// without limit. A dropped run is recoverable by re-posting the same request.
const RUN_TTL_MS = Number(process.env.SETTLEMENT_RUN_TTL_MS ?? 6 * 60 * 60 * 1000)
const MAX_RUNS = Number(process.env.MAX_SETTLEMENT_RUNS ?? 100)
const memoryRuns = new ExpiringStore({ ttlMs: RUN_TTL_MS, maxEntries: MAX_RUNS })

/** Test-only: drop every in-memory run so cases do not observe each other's state. */
export function _resetSettlementRunsForTesting() {
  memoryRuns.clear()
}

/** Settlement runs in this process only, for running without Postgres. */
export function memoryRunStore() {
  return {
    async save({ result, sessionId }) {
      memoryRuns.set(result.runId, { result, sessionId })
    },
    get: async (runId) => memoryRuns.get(runId)?.result ?? null,
    list: async () =>
      [...memoryRuns].map(([runId, { result, sessionId }]) => ({
        runId,
        sessionId,
        symbol: result.symbol,
        valuationDate: result.valuationDate,
        generatedAt: result.generatedAt,
        summary: result.summary,
      })),
    delete: async (runId) => memoryRuns.delete(runId),
  }
}
