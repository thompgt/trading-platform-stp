import { httpError } from '../middleware/errors.js'

/** Breaks held at once in memory. Past this the oldest decided one goes; pending ones never do. */
const MAX_BREAKS = 1000
const LIST_LIMIT = 500

const duplicate = (id) => httpError(409, `Break ${id} was already reported`, { kind: 'duplicate_break' })
const notFound = (id) => httpError(404, `No break with id ${id}`, { kind: 'not_found' })

/** The rules a decision must pass, whichever store holds the break. */
function assertDecidable(record, officerId) {
  if (record.status !== 'PENDING_APPROVAL') {
    throw httpError(409, `Break ${record.id} was already ${record.status.toLowerCase()}`, { kind: 'already_decided' })
  }
  // Maker-checker: whoever reported the break cannot also sign it off.
  if (officerId === record.reportedBy) {
    throw httpError(403, 'The officer who reported a break cannot decide it', { kind: 'same_maker_checker' })
  }
}

function decisionOn(record, { decision, officerId, notes }) {
  return {
    decision,
    decidedBy: officerId,
    action: record.diagnosis.proposedAction,
    notes,
    decidedAt: new Date().toISOString(),
  }
}

const statusFor = (decision) => (decision === 'APPROVE' ? 'APPROVED' : 'REJECTED')

function toBreak(row) {
  return {
    ...row.details,
    id: row.id,
    breakType: row.break_type,
    reportedBy: row.reported_by,
    ...(row.execution_id ? { executionId: row.execution_id } : {}),
    diagnosis: row.diagnosis,
    status: row.status,
    ...(row.decision ? { decision: row.decision } : {}),
    reportedAt: row.reported_at.toISOString(),
  }
}

/** Save a new break with the caller's connection or transaction. */
export async function insertBreak(db, { id, breakType, reportedBy, executionId = null, diagnosis, ...details }) {
  const [row] = await db.query(
    `INSERT INTO ops_breaks (id, break_type, reported_by, execution_id, details, diagnosis)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING RETURNING *`,
    [id, breakType, reportedBy, executionId, JSON.stringify(details), JSON.stringify(diagnosis)],
  )
  if (!row) throw duplicate(id)
  return toBreak(row)
}

/** Breaks in Postgres: they survive a restart and are shared by every instance. */
export function postgresBreakStore(pg) {
  return {
    async list() {
      const rows = await pg.query(`SELECT * FROM ops_breaks ORDER BY reported_at DESC, id LIMIT ${LIST_LIMIT}`)
      return rows.map(toBreak)
    },
    async get(id) {
      const row = await pg.one(`SELECT * FROM ops_breaks WHERE id = $1`, [id])
      if (!row) throw notFound(id)
      return toBreak(row)
    },
    async assertNew(id) {
      if (await pg.one(`SELECT 1 AS ok FROM ops_breaks WHERE id = $1`, [id])) throw duplicate(id)
    },
    create: (record) => insertBreak(pg, record),
    decide(id, input) {
      return pg.transaction(async (tx) => {
        const row = await tx.one(`SELECT * FROM ops_breaks WHERE id = $1 FOR UPDATE`, [id])
        if (!row) throw notFound(id)
        const record = toBreak(row)
        assertDecidable(record, input.officerId)
        const updated = await tx.one(
          `UPDATE ops_breaks SET status = $1, decided_by = $2, decision = $3 WHERE id = $4 RETURNING *`,
          [statusFor(input.decision), input.officerId, JSON.stringify(decisionOn(record, input)), id],
        )
        return toBreak(updated)
      })
    },
  }
}

/** Breaks in this process only, for running without Postgres. Lost on restart. */
export function memoryBreakStore() {
  const breaks = new Map()

  function makeRoom() {
    if (breaks.size < MAX_BREAKS) return
    for (const [key, b] of breaks) {
      if (b.status !== 'PENDING_APPROVAL') {
        breaks.delete(key)
        return
      }
    }
    throw httpError(429, `${MAX_BREAKS} breaks are awaiting a decision; decide some first`, { kind: 'capacity' })
  }

  async function get(id) {
    const record = breaks.get(id)
    if (!record) throw notFound(id)
    return record
  }

  return {
    list: async () => [...breaks.values()].reverse(),
    get,
    async assertNew(id) {
      if (breaks.has(id)) throw duplicate(id)
    },
    async create(input) {
      await this.assertNew(input.id)
      makeRoom()
      const record = { ...input, status: 'PENDING_APPROVAL', reportedAt: new Date().toISOString() }
      breaks.set(record.id, record)
      return record
    },
    async decide(id, input) {
      const record = await get(id)
      assertDecidable(record, input.officerId)
      record.status = statusFor(input.decision)
      record.decision = decisionOn(record, input)
      return record
    },
  }
}
