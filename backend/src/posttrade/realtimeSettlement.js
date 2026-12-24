import crypto from 'node:crypto'
import { notionalCents } from './money.js'
import { ACCOUNTS } from './ledger.js'
import { TOPICS, createEventEnvelope } from '../events/topics.js'

/** Standard fee rate: 0.05% of trade notional */
export const BROKER_COMMISSION_RATE = 0.0005

/**
 * The double-entry lines for one fill settling delivery-versus-payment, on the chart of
 * accounts in ledger.js. A sale takes the shares off the books at `costCents` and books the
 * difference from the proceeds as realised P&L; without a cost it assumes they were carried at
 * the sale price.
 */
export function settlementLines({ side, notionalCents, feeCents, costCents = notionalCents }) {
  const debit = (account, cents) => ({ account, debitCents: cents, creditCents: 0 })
  const credit = (account, cents) => ({ account, debitCents: 0, creditCents: cents })
  const fee = debit(ACCOUNTS.COMMISSION_EXPENSE, feeCents)
  const pnl = notionalCents - costCents
  const lines =
    side === 'BUY'
      ? [debit(ACCOUNTS.SECURITIES, notionalCents), fee, credit(ACCOUNTS.CASH, notionalCents + feeCents)]
      : [
          debit(ACCOUNTS.CASH, notionalCents - feeCents),
          fee,
          credit(ACCOUNTS.SECURITIES, costCents),
          pnl >= 0 ? credit(ACCOUNTS.REALISED_PNL, pnl) : debit(ACCOUNTS.REALISED_PNL, -pnl),
        ]
  // The journal refuses a line that moves nothing.
  return lines.filter((l) => l.debitCents > 0 || l.creditCents > 0)
}

/**
 * Process a single execution fill in real-time, enforcing continuous DVP settlement.
 *
 * @param {object} fill - Execution fill record
 * @param {object} accountBooks - In-memory or database ledger context
 * @param {object} [options]
 * @param {object} [options.eventBus] - EventBus instance to publish settlement events
 * @returns {Promise<object>} Settlement result
 */
export async function processRealtimeSettlement(
  fill,
  accountBooks,
  { eventBus = null } = {},
) {
  const { orderId, venueExecId, symbol, side, quantity, price, accountId = 'ACC-DEFAULT' } = fill
  const notional = notionalCents(quantity, price)
  const feeCents = Math.round(notional * BROKER_COMMISSION_RATE)
  const netCashCents = side === 'BUY' ? notional + feeCents : notional - feeCents

  // A buy the account cannot fund fails here rather than overdrawing the books.
  if (accountBooks.cashCents != null && side === 'BUY' && accountBooks.cashCents < netCashCents) {
    const breakRecord = {
      id: crypto.randomUUID(),
      breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS',
      orderId,
      accountId,
      venueExecId,
      symbol,
      side,
      quantity,
      requiredCashCents: netCashCents,
      availableCashCents: accountBooks.cashCents || 0,
      detectedAt: new Date().toISOString(),
      status: 'OPEN',
    }

    if (eventBus) {
      const failEvent = createEventEnvelope({
        eventType: 'SETTLEMENT_FAILED',
        topic: TOPICS.SETTLEMENT_EVENTS,
        aggregateType: 'settlement',
        aggregateId: breakRecord.id,
        payload: { break: breakRecord },
      })
      await eventBus.publish(TOPICS.SETTLEMENT_EVENTS, failEvent, { key: orderId })

      const opsEvent = createEventEnvelope({
        eventType: 'RECON_BREAK_DETECTED',
        topic: TOPICS.OPS_BREAKS,
        aggregateType: 'ops_break',
        aggregateId: breakRecord.id,
        payload: { break: breakRecord },
      })
      await eventBus.publish(TOPICS.OPS_BREAKS, opsEvent, { key: breakRecord.id })
    }

    return {
      status: 'FAILED',
      break: breakRecord,
    }
  }

  // Double-entry lines for delivery-versus-payment, posted to the chart of accounts in
  // ledger.js (the same codes migrations/003 seeds into ledger_accounts).
  const entryId = crypto.randomUUID()
  const lines = settlementLines({ side, notionalCents: notional, feeCents })

  // Verify Trial Balance Invariant: Total Debits == Total Credits
  const totalDebits = lines.reduce((s, l) => s + l.debitCents, 0)
  const totalCredits = lines.reduce((s, l) => s + l.creditCents, 0)
  if (totalDebits !== totalCredits) {
    throw new Error(`Double-entry ledger out of balance! Debits: ${totalDebits}, Credits: ${totalCredits}`)
  }

  // Update account balances
  if (accountBooks.cashCents != null) {
    accountBooks.cashCents += side === 'BUY' ? -netCashCents : netCashCents
  }
  if (accountBooks.positions) {
    const currentQty = accountBooks.positions[symbol] || 0
    accountBooks.positions[symbol] = currentQty + (side === 'BUY' ? quantity : -quantity)
  }

  const settlementRecord = {
    id: crypto.randomUUID(),
    orderId,
    accountId,
    venueExecId,
    symbol,
    side,
    quantity,
    price,
    notionalCents: notional,
    feeCents,
    netCashCents,
    status: 'SETTLED',
    journalEntryId: entryId,
    journalLines: lines,
    settledAt: new Date().toISOString(),
  }

  if (eventBus) {
    const settledEvent = createEventEnvelope({
      eventType: 'SETTLEMENT_SETTLED',
      topic: TOPICS.SETTLEMENT_EVENTS,
      aggregateType: 'settlement',
      aggregateId: settlementRecord.id,
      payload: { settlement: settlementRecord },
    })
    await eventBus.publish(TOPICS.SETTLEMENT_EVENTS, settledEvent, { key: orderId })
  }

  return {
    status: 'SETTLED',
    settlement: settlementRecord,
  }
}
