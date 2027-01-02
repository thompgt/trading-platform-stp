import { randomUUID } from 'node:crypto'
import { diagnoseOpsBreak } from '../agents/opsAgent.js'
import { httpError } from '../middleware/errors.js'
import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { planTrade } from '../books/booking.js'
import { ledgerBalances, postEntry } from '../books/journal.js'
import { closeLot, getPosition, openLot, openLots, recordMovement, savePosition } from '../books/positions.js'
import { findInstruments } from '../instruments/quotes.js'
import { isMargined } from '../instruments/instrument.js'
import { transitionOrder } from '../orders/stateMachine.js'
import { ORDER_COLUMNS, fromMicros } from '../orders/orderShape.js'
import { marketDate } from '../posttrade/calendar.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { insertBreak } from '../stores/breakStore.js'
import {
  bookingAmounts, cashShortfall, deliveryShortfall, exchangeAmounts, netCashOf, nextSettlementStep, orderProgress, settlementDates,
} from './settlementRules.js'

/** Who reports a break the pipeline finds, so any human officer may decide it. */
export const SETTLEMENT_ACTOR = 'settlement-engine'

/**
 * Take one fill as far through settlement as it can go now, in one transaction with the events
 * that say so.
 *
 * The first call allocates the fill and books the trade: position, tax lots, realised P&L and
 * the journal entry. On a same-day account cash moves at once. On a T+1 account the trade is
 * booked against a receivable or payable and waits as PENDING until its settlement date, when
 * another call exchanges the cash. Margined contracts always settle the same day.
 *
 * A fill the account cannot deliver on is recorded FAILED with a break for a human.
 *
 * Safe to call any number of times: a settled fill is never settled again, one not yet due is
 * left alone, and a failed one is only tried again with `retry`.
 *
 * @param {object} deps
 * @param {object} deps.pg
 * @param {() => Date} [deps.now]
 * @param {string} executionId
 * @param {{ retry?: boolean }} [options]
 * @returns {Promise<{ status: 'SETTLED'|'PENDING'|'FAILED'|'SKIPPED', breakId?: string }>}
 */
export async function settleExecution({ pg, now = () => new Date() }, executionId, { retry = false } = {}) {
  return pg.transaction(async (tx) => {
    const execution = await tx.one(
      `SELECT e.id, e.order_id, e.quantity, e.price, e.fee_cents, e.regulatory_cents, e.executed_at,
              o.account_id, o.symbol, o.side, o.lot_ids
         FROM executions e JOIN orders o ON o.id = e.order_id
        WHERE e.id = $1`,
      [executionId],
    )
    if (!execution) return { status: 'SKIPPED' }

    // Account first, then order — the order intake takes them in. Holding the account makes
    // the cash and position reads below true until commit.
    const account = await tx.one(`SELECT id, settlement_days FROM accounts WHERE id = $1 FOR UPDATE`, [execution.account_id])
    const order = await tx.one(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1 FOR UPDATE`, [execution.order_id])
    const previous = await tx.one(
      `SELECT status, booked, net_cash_cents, trade_date::text AS trade_date, settle_on::text AS settle_on FROM settlements WHERE execution_id = $1`,
      [executionId],
    )
    const step = nextSettlementStep(previous, { today: marketDate(now()), retry })
    if (step === 'SKIP') return { status: 'SKIPPED' }

    const context = {
      execution,
      order,
      previous,
      fill: {
        executionId, orderId: execution.order_id, accountId: account.id, symbol: execution.symbol, side: execution.side,
        quantity: Number(execution.quantity), price: fromMicros(execution.price),
      },
    }
    const result = step === 'EXCHANGE_CASH' ? await exchangeCash(tx, context) : await bookTrade(tx, account, context)
    await advanceOrder(tx, order)
    return result
  })
}

/** Trade date: put the trade in the books, and settle it too on a same-day account. */
async function bookTrade(tx, account, context) {
  const { execution, previous, fill } = context
  const { executionId, orderId, accountId, symbol, side, quantity, price } = fill
  if (!previous) {
    await tx.query(
      `INSERT INTO allocations (execution_id, order_id, account_id, symbol, side, quantity, price_micros)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [executionId, orderId, accountId, symbol, side, quantity, execution.price],
    )
  }

  const instrument = (await findInstruments(tx, [symbol])).get(symbol)
  if (!instrument) throw new Error(`${symbol} is not in the instrument master`)
  if (instrument.status === 'EXPIRED') throw httpError(409, `${symbol} has expired, so this fill can no longer settle`, { kind: 'expired' })
  const position = await getPosition(tx, accountId, symbol)
  const { tradeDate, sameDay, settleOn } = settlementDates({
    executedAt: execution.executed_at, settlementDays: account.settlement_days, instrument,
  })

  const undeliverable = deliveryShortfall({ side, instrument, quantity, heldQuantity: position.quantity })
  if (undeliverable) return fail(tx, context, { tradeDate, settleOn, netCashCents: 0, booked: false }, undeliverable)

  const regulatoryCents = Number(execution.regulatory_cents)
  const plan = planTrade({
    instrument, side, quantity, price, position,
    fees: { regulatoryCents, commissionCents: Number(execution.fee_cents) - regulatoryCents },
    lots: isMargined(instrument) ? [] : await openLots(tx, accountId, symbol, execution.lot_ids),
  })
  const netCashCents = netCashOf({ side, instrument, cashCents: plan.cashCents })
  if (sameDay && !isMargined(instrument)) {
    const shortfall = cashShortfall(plan.cashCents, await settledCash(tx, accountId))
    if (shortfall) return fail(tx, context, { tradeDate, settleOn, netCashCents, booked: false }, shortfall)
  }

  const entry = await postEntry(tx, {
    accountId, type: 'TRADE', reference: executionId, description: `${side} ${quantity} ${symbol} @ ${price}`,
    amounts: bookingAmounts(plan, { sameDay }),
  })
  for (const closure of plan.closures) await closeLot(tx, closure, { executionId, reason: 'TRADE', closedOn: tradeDate })
  if (plan.newLot) await openLot(tx, { accountId, symbol, executionId, openedOn: tradeDate, ...plan.newLot })
  await savePosition(tx, accountId, instrument, plan.position)
  await recordMovement(tx, {
    accountId, symbol, quantity: side === 'BUY' ? quantity : -quantity, effectiveOn: tradeDate, kind: 'TRADE', reference: executionId,
  })

  const status = sameDay ? 'SETTLED' : 'PENDING'
  await saveSettlement(tx, fill, { status, booked: true, tradeDate, settleOn, netCashCents, entryId: entry.id })
  if (sameDay) await resolveBreak(tx, executionId)
  await publish(tx, TOPICS.SETTLEMENT_EVENTS, sameDay ? 'SETTLEMENT_SETTLED' : 'TRADE_BOOKED', executionId, {
    settlement: {
      ...fill, tradeDate, settleOn, netCashCents, feeCents: Number(execution.fee_cents), realisedCents: plan.realisedCents,
      journalEntryId: entry.id, journalLines: entry.lines,
    },
  })
  return { status }
}

/** Settlement date: clear the receivable or payable the trade was booked against. */
async function exchangeCash(tx, context) {
  const { fill, previous } = context
  const { executionId, accountId, side } = fill
  const netCashCents = Number(previous.net_cash_cents)
  const cashCents = side === 'BUY' ? -netCashCents : netCashCents
  const booking = { booked: true, tradeDate: previous.trade_date, settleOn: previous.settle_on, netCashCents }
  const shortfall = cashShortfall(cashCents, await settledCash(tx, accountId))
  if (shortfall) return fail(tx, context, booking, shortfall)
  const entry = await postEntry(tx, {
    accountId, type: 'SETTLEMENT', reference: executionId, description: `Settle ${side} ${fill.quantity} ${fill.symbol}`,
    amounts: exchangeAmounts(cashCents),
  })
  await saveSettlement(tx, fill, { status: 'SETTLED', ...booking, entryId: entry.id })
  await resolveBreak(tx, executionId)
  await publish(tx, TOPICS.SETTLEMENT_EVENTS, 'SETTLEMENT_SETTLED', executionId, {
    settlement: { ...fill, netCashCents, journalEntryId: entry.id, journalLines: entry.lines },
  })
  return { status: 'SETTLED' }
}

const settledCash = async (tx, accountId) => (await ledgerBalances(tx, accountId))[ACCOUNTS.CASH]

async function fail(tx, { fill, previous }, settlement, shortfall) {
  await saveSettlement(tx, fill, { status: 'FAILED', ...settlement })
  // A retry that fails again still has its first break open.
  if (previous?.status === 'FAILED') return { status: 'FAILED' }
  const facts = { id: randomUUID(), reportedBy: SETTLEMENT_ACTOR, ...fill, ...shortfall }
  // The runbook only, never the model: a network call has no place inside a transaction.
  const diagnosis = await diagnoseOpsBreak(facts, { useLlm: false })
  const record = await insertBreak(tx, { ...facts, diagnosis })
  await publish(tx, TOPICS.SETTLEMENT_EVENTS, 'SETTLEMENT_FAILED', fill.executionId, { break: record })
  await publish(tx, TOPICS.OPS_BREAKS, 'RECON_BREAK_DETECTED', record.id, { break: record })
  return { status: 'FAILED', breakId: record.id }
}

const resolveBreak = (tx, executionId) =>
  tx.query(`UPDATE ops_breaks SET status = 'RESOLVED' WHERE execution_id = $1 AND status = 'APPROVED'`, [executionId])

function publish(tx, topic, eventType, aggregateId, payload) {
  const aggregateType = topic === TOPICS.OPS_BREAKS ? 'ops_break' : 'settlement'
  return insertOutboxEvent(tx, { topic, aggregateType, aggregateId, eventType, payload })
}

function saveSettlement(tx, { executionId, orderId, accountId }, { status, booked, tradeDate, settleOn, netCashCents, entryId = null }) {
  return tx.query(
    `INSERT INTO settlements (execution_id, order_id, account_id, status, booked, trade_date, settle_on, net_cash_cents,
                              journal_entry_id, settled_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $4 = 'SETTLED' THEN now() END)
     ON CONFLICT (execution_id) DO UPDATE
       SET status = EXCLUDED.status, booked = EXCLUDED.booked, net_cash_cents = EXCLUDED.net_cash_cents,
           journal_entry_id = COALESCE(EXCLUDED.journal_entry_id, settlements.journal_entry_id),
           settled_at = EXCLUDED.settled_at, attempts = settlements.attempts + 1`,
    [executionId, orderId, accountId, status, booked, tradeDate, settleOn, netCashCents, entryId],
  )
}

async function advanceOrder(tx, order) {
  const counts = await tx.one(
    `SELECT count(*)::int AS fills, count(s.execution_id)::int AS attempted,
            count(*) FILTER (WHERE s.status = 'SETTLED')::int AS settled
       FROM executions e LEFT JOIN settlements s ON s.execution_id = e.id
      WHERE e.order_id = $1`,
    [order.id],
  )
  let current = order
  for (const status of orderProgress(order.status, counts)) {
    current = await transitionOrder(tx, current, status, { actor: SETTLEMENT_ACTOR })
  }
}
