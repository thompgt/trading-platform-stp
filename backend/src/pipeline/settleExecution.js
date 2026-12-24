import { randomUUID } from 'node:crypto'
import { diagnoseOpsBreak } from '../agents/opsAgent.js'
import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { transitionOrder } from '../orders/stateMachine.js'
import { ORDER_COLUMNS, fromMicros } from '../orders/orderShape.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { notionalCents } from '../posttrade/money.js'
import { settlementLines } from '../posttrade/realtimeSettlement.js'
import { insertBreak } from '../stores/breakStore.js'

/** Who reports a break the pipeline finds, so any human officer may decide it. */
export const SETTLEMENT_ACTOR = 'settlement-engine'

/**
 * Settle one fill: allocate it, exchange cash for securities, post the journal entry and move
 * the order on — in one transaction, along with the events that say so. A fill the account
 * cannot deliver on is recorded FAILED with a break for a human, and nothing is posted.
 *
 * Safe to call any number of times: a fill already attempted is left alone unless `retry` is
 * set, and a settled one is never settled again.
 *
 * @param {object} deps
 * @param {object} deps.pg
 * @param {number} deps.startingCashCents paper capital each account starts with
 * @param {string} executionId
 * @param {{ retry?: boolean }} [options]
 * @returns {Promise<{ status: 'SETTLED'|'FAILED'|'SKIPPED', breakId?: string }>}
 */
export async function settleExecution({ pg, startingCashCents }, executionId, { retry = false } = {}) {
  return pg.transaction(async (tx) => {
    const execution = await tx.one(
      `SELECT e.id, e.order_id, e.quantity, e.price, e.fee_cents, o.account_id, o.symbol, o.side
         FROM executions e JOIN orders o ON o.id = e.order_id
        WHERE e.id = $1`,
      [executionId],
    )
    if (!execution) return { status: 'SKIPPED' }
    const { account_id: accountId, order_id: orderId, symbol, side } = execution

    // Account first, then order — the order intake takes them in. Holding the account makes
    // the cash and position reads below true until commit.
    await tx.query(`SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, [accountId])
    const order = await tx.one(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 FOR UPDATE`, [orderId])

    const previous = await tx.one(`SELECT status FROM settlements WHERE execution_id = $1`, [executionId])
    if (previous && !(retry && previous.status === 'FAILED')) return { status: 'SKIPPED' }

    const quantity = Number(execution.quantity)
    const price = fromMicros(execution.price)
    const notional = notionalCents(quantity, price)
    const feeCents = Number(execution.fee_cents)
    const netCashCents = side === 'BUY' ? notional + feeCents : notional - feeCents

    if (!previous) {
      await tx.query(
        `INSERT INTO allocations (execution_id, order_id, account_id, symbol, side, quantity, price_micros)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [executionId, orderId, accountId, symbol, side, quantity, execution.price],
      )
    }

    const cash = await tx.one(
      `SELECT COALESCE(sum(debit_cents - credit_cents), 0)::bigint AS cents
         FROM journal_lines WHERE account_id = $1 AND ledger_code = $2`,
      [accountId, ACCOUNTS.CASH],
    )
    const availableCashCents = startingCashCents + Number(cash.cents)
    const position = await tx.one(
      `SELECT quantity, cost_cents FROM positions WHERE account_id = $1 AND symbol = $2`,
      [accountId, symbol],
    )
    const held = Number(position?.quantity ?? 0)
    const heldCostCents = Number(position?.cost_cents ?? 0)
    const fillFacts = { executionId, orderId, accountId, symbol, side, quantity, price }

    const shortfall =
      side === 'BUY' && availableCashCents < netCashCents
        ? {
            breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS',
            requiredCashCents: netCashCents,
            availableCashCents,
          }
        : side === 'SELL' && held < quantity
          ? { breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_SECURITIES', heldQuantity: held }
          : null

    if (shortfall) {
      await saveSettlement(tx, { executionId, orderId, accountId, status: 'FAILED', netCashCents })
      if (previous) {
        await advanceOrder(tx, order)
        return { status: 'FAILED' }
      }
      const facts = { id: randomUUID(), reportedBy: SETTLEMENT_ACTOR, ...fillFacts, ...shortfall }
      // The runbook only, never the model: a network call has no place inside a transaction.
      const diagnosis = await diagnoseOpsBreak(facts, { useLlm: false })
      const record = await insertBreak(tx, { ...facts, diagnosis })
      await publish(tx, TOPICS.SETTLEMENT_EVENTS, 'SETTLEMENT_FAILED', executionId, { break: record })
      await publish(tx, TOPICS.OPS_BREAKS, 'RECON_BREAK_DETECTED', record.id, { break: record })
      await advanceOrder(tx, order)
      return { status: 'FAILED', breakId: record.id }
    }

    // Relieve a sale at the exact cost of the shares sold; closing out takes all that is left.
    const costCents =
      side === 'BUY' ? notional : held === quantity ? heldCostCents : Math.round((heldCostCents * quantity) / held)
    const lines = settlementLines({ side, notionalCents: notional, feeCents, costCents })
    const entry = await tx.one(
      `INSERT INTO journal_entries (reference_type, reference_id, description)
       VALUES ('TRADE', $1, $2) RETURNING id`,
      [executionId, `${side} ${quantity} ${symbol} @ ${price}`],
    )
    for (const line of lines) {
      await tx.query(
        `INSERT INTO journal_lines (entry_id, account_id, ledger_code, debit_cents, credit_cents)
         VALUES ($1, $2, $3, $4, $5)`,
        [entry.id, accountId, line.account, line.debitCents, line.creditCents],
      )
    }

    const newQuantity = held + (side === 'BUY' ? quantity : -quantity)
    const newCostCents = heldCostCents + (side === 'BUY' ? costCents : -costCents)
    const avgCostMicros = newQuantity === 0 ? 0 : Math.round((newCostCents * 10_000) / newQuantity)
    await tx.query(
      `INSERT INTO positions (account_id, symbol, quantity, cost_cents, avg_cost_micros)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account_id, symbol) DO UPDATE
         SET quantity = EXCLUDED.quantity, cost_cents = EXCLUDED.cost_cents,
             avg_cost_micros = EXCLUDED.avg_cost_micros,
             version = positions.version + 1, updated_at = now()`,
      [accountId, symbol, newQuantity, newCostCents, avgCostMicros],
    )

    await saveSettlement(tx, {
      executionId, orderId, accountId, status: 'SETTLED', netCashCents, journalEntryId: entry.id,
    })
    await tx.query(
      `UPDATE ops_breaks SET status = 'RESOLVED' WHERE execution_id = $1 AND status = 'APPROVED'`,
      [executionId],
    )
    await publish(tx, TOPICS.SETTLEMENT_EVENTS, 'SETTLEMENT_SETTLED', executionId, {
      settlement: {
        ...fillFacts, notionalCents: notional, feeCents, netCashCents, journalEntryId: entry.id, journalLines: lines,
      },
    })
    await advanceOrder(tx, order)
    return { status: 'SETTLED' }
  })
}

function publish(tx, topic, eventType, aggregateId, payload) {
  const aggregateType = topic === TOPICS.OPS_BREAKS ? 'ops_break' : 'settlement'
  return insertOutboxEvent(tx, { topic, aggregateType, aggregateId, eventType, payload })
}

function saveSettlement(tx, { executionId, orderId, accountId, status, netCashCents, journalEntryId = null }) {
  return tx.query(
    `INSERT INTO settlements (execution_id, order_id, account_id, status, net_cash_cents, journal_entry_id, settled_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4 = 'SETTLED' THEN now() END)
     ON CONFLICT (execution_id) DO UPDATE
       SET status = EXCLUDED.status, journal_entry_id = EXCLUDED.journal_entry_id,
           settled_at = EXCLUDED.settled_at, attempts = settlements.attempts + 1`,
    [executionId, orderId, accountId, status, netCashCents, journalEntryId],
  )
}

/** FILLED → ALLOCATED once every fill is allocated, → SETTLED once every fill has settled. */
async function advanceOrder(tx, order) {
  const counts = await tx.one(
    `SELECT count(*)::int AS fills, count(s.execution_id)::int AS attempted,
            count(*) FILTER (WHERE s.status = 'SETTLED')::int AS settled
       FROM executions e LEFT JOIN settlements s ON s.execution_id = e.id
      WHERE e.order_id = $1`,
    [order.id],
  )
  let current = order
  if (current.status === 'FILLED' && counts.attempted === counts.fills) {
    current = await transitionOrder(tx, current, 'ALLOCATED', { actor: SETTLEMENT_ACTOR })
  }
  if (current.status === 'ALLOCATED' && counts.settled === counts.fills) {
    await transitionOrder(tx, current, 'SETTLED', { actor: SETTLEMENT_ACTOR })
  }
}
