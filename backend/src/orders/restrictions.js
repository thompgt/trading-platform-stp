import { httpError } from '../middleware/errors.js'

const COLUMNS = 'symbol, reason, restricted_by, restricted_at'

const toRestriction = (row) => row && {
  symbol: row.symbol, reason: row.reason, restrictedBy: row.restricted_by, restrictedAt: row.restricted_at.toISOString(),
}

/** The symbols off limits now, in alphabetical order. */
export async function listRestrictions(pg) {
  return (await pg.query(`SELECT ${COLUMNS} FROM symbol_restrictions WHERE lifted_at IS NULL ORDER BY symbol`)).map(toRestriction)
}

/**
 * The restriction an order in this instrument would break, or null. A contract is covered by a
 * restriction on what it is written on or priced from: an option on a restricted share is still
 * a bet on that share.
 */
export async function restrictionOn(tx, instrument) {
  if (!instrument) return null
  const [row] = await tx.query(
    `SELECT ${COLUMNS} FROM symbol_restrictions WHERE lifted_at IS NULL AND symbol = ANY($1) ORDER BY id LIMIT 1`,
    [[instrument.symbol, instrument.underlying, instrument.priceSymbol].filter(Boolean)],
  )
  return toRestriction(row) ?? null
}

/** Put a symbol off limits. It need not be known yet. */
export async function restrictSymbol(pg, { symbol, reason, actor }) {
  const [row] = await pg.query(
    `INSERT INTO symbol_restrictions (symbol, reason, restricted_by) VALUES ($1, $2, $3)
     ON CONFLICT (symbol) WHERE lifted_at IS NULL DO NOTHING RETURNING ${COLUMNS}`,
    [symbol, reason, actor],
  )
  if (!row) throw httpError(409, `${symbol} is already restricted`, { kind: 'already_restricted' })
  return toRestriction(row)
}

export async function liftRestriction(pg, { symbol, actor }) {
  const [row] = await pg.query(
    `UPDATE symbol_restrictions SET lifted_by = $2, lifted_at = now() WHERE symbol = $1 AND lifted_at IS NULL RETURNING symbol`,
    [symbol, actor],
  )
  if (!row) throw httpError(404, `${symbol} is not restricted`, { kind: 'not_found' })
}
