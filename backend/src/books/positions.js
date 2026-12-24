import { INSTRUMENT_COLUMNS, toInstrument } from '../instruments/instrument.js'
import { roundHalfUp } from '../posttrade/money.js'

/** One position, or an empty one. Lock the account first when the answer will be acted on. */
export async function getPosition(tx, accountId, symbol) {
  const row = await tx.one(`SELECT quantity, cost_cents FROM positions WHERE account_id = $1 AND symbol = $2`, [accountId, symbol])
  return { quantity: Number(row?.quantity ?? 0), costCents: Number(row?.cost_cents ?? 0) }
}

/** Every open position with its instrument, by symbol. */
export async function openPositions(tx, accountId) {
  const rows = await tx.query(
    `SELECT p.quantity, p.cost_cents, i.*
       FROM positions p JOIN (SELECT ${INSTRUMENT_COLUMNS} FROM instruments) i ON i.symbol = p.symbol
      WHERE p.account_id = $1 AND p.quantity <> 0 ORDER BY p.symbol`,
    [accountId],
  )
  return rows.map((r) => ({ instrument: toInstrument(r), quantity: Number(r.quantity), costCents: Number(r.cost_cents) }))
}

export async function savePosition(tx, accountId, instrument, { quantity, costCents }) {
  const units = Math.abs(quantity) * instrument.multiplier
  const avgCostMicros = units === 0 ? 0 : roundHalfUp((Math.abs(costCents) * 10_000) / units)
  await tx.query(
    `INSERT INTO positions (account_id, symbol, quantity, cost_cents, avg_cost_micros)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id, symbol) DO UPDATE
       SET quantity = EXCLUDED.quantity, cost_cents = EXCLUDED.cost_cents, avg_cost_micros = EXCLUDED.avg_cost_micros,
           version = positions.version + 1, updated_at = now()`,
    [accountId, instrument.symbol, quantity, costCents, avgCostMicros],
  )
}

/** Record a change to a position; `kind` and `reference` make recording it twice an error. */
export async function recordMovement(tx, { accountId, symbol, quantity, effectiveOn, kind, reference }) {
  await tx.query(
    `INSERT INTO position_movements (account_id, symbol, quantity, effective_on, kind, reference_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [accountId, symbol, quantity, effectiveOn, kind, reference],
  )
}

/** Open lots, the preferred ones first and in the order given, then oldest first. */
export async function openLots(tx, accountId, symbol, preferred = null) {
  const rows = await tx.query(
    `SELECT id, remaining, cost_cents, fee_cents, opened_on::text AS opened_on FROM tax_lots
      WHERE account_id = $1 AND symbol = $2 AND remaining <> 0
      ORDER BY array_position($3::uuid[], id) NULLS LAST, opened_on, created_at, id`,
    [accountId, symbol, preferred],
  )
  return rows.map((r) => ({
    id: r.id, remaining: Number(r.remaining), costCents: Number(r.cost_cents), feeCents: Number(r.fee_cents), openedOn: r.opened_on,
  }))
}

export async function openLot(tx, { accountId, symbol, executionId, openedOn, quantity, costCents, feeCents }) {
  await tx.query(
    `INSERT INTO tax_lots (account_id, symbol, execution_id, opened_on, quantity, remaining, cost_cents, fee_cents)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`,
    [accountId, symbol, executionId, openedOn, quantity, costCents, feeCents],
  )
}

/** Take a closure out of its lot and keep the record of it. */
export async function closeLot(tx, closure, { executionId = null, reason, closedOn }) {
  await tx.query(
    `UPDATE tax_lots SET remaining = remaining - sign(remaining) * $2::numeric, cost_cents = cost_cents - $3, fee_cents = fee_cents - $4
      WHERE id = $1`,
    [closure.lotId, closure.quantity, closure.costCents, closure.feeCents],
  )
  await tx.query(
    `INSERT INTO lot_closures (lot_id, execution_id, reason, closed_on, quantity, proceeds_cents, cost_cents, fee_cents)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      closure.lotId, executionId, reason, closedOn, closure.quantity, closure.proceedsCents, closure.basisCents,
      closure.feeCents + closure.closingFeeCents,
    ],
  )
}
