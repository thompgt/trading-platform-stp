import { isDerivative, isMargined } from '../instruments/instrument.js'
import { addBusinessDays, isoDate, tradeDateOf } from '../posttrade/calendar.js'
import { ACCOUNTS } from '../posttrade/ledger.js'

/**
 * The decisions settleExecution.js makes, with no database: it reads the rows, asks here what
 * they mean, and writes the answer.
 */

/**
 * What to do with a fill now. A settled one is never settled again, a failed one is only tried
 * again when asked, and one waiting for its settlement date waits.
 *
 * @param {{ status: string, booked: boolean, settle_on: string }|null} previous its settlement so far
 * @returns {'SKIP'|'BOOK'|'EXCHANGE_CASH'}
 */
export function nextSettlementStep(previous, { today, retry = false }) {
  if (!previous) return 'BOOK'
  if (previous.status === 'SETTLED') return 'SKIP'
  if (previous.status === 'FAILED' && !retry) return 'SKIP'
  if (previous.status === 'PENDING' && previous.settle_on > today) return 'SKIP'
  return previous.booked ? 'EXCHANGE_CASH' : 'BOOK'
}

/** When a trade settles. Margined contracts settle the day they trade, whatever the account does. */
export function settlementDates({ executedAt, settlementDays, instrument }) {
  const tradeDate = tradeDateOf(executedAt)
  const sameDay = settlementDays === 0 || isMargined(instrument)
  return { tradeDate, sameDay, settleOn: sameDay ? tradeDate : isoDate(addBusinessDays(tradeDate, settlementDays)) }
}

/** A sale of something the account has to hand over, and does not have enough of. */
export function deliveryShortfall({ side, instrument, quantity, heldQuantity }) {
  return side === 'SELL' && !isDerivative(instrument) && heldQuantity < quantity
    ? { breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_SECURITIES', heldQuantity }
    : null
}

/** A payment the account cannot make. `cashCents` is signed: negative is money going out. */
export function cashShortfall(cashCents, availableCashCents) {
  return cashCents < 0 && availableCashCents < -cashCents
    ? { breakType: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS', requiredCashCents: -cashCents, availableCashCents }
    : null
}

/** What the settlements table holds: positive the usual way round for the side. */
export const netCashOf = ({ side, instrument, cashCents }) => (side === 'BUY' && !isMargined(instrument) ? -cashCents : cashCents)

/**
 * The trade-date entry. A trade that settles later owes or is owed its cash until then, so the
 * same amount goes to the payable or receivable instead.
 */
export function bookingAmounts(plan, { sameDay }) {
  if (sameDay) return { ...plan.amounts }
  const { [ACCOUNTS.CASH]: cashCents, ...amounts } = plan.amounts
  return { ...amounts, [owedAccount(cashCents)]: cashCents }
}

/** The settlement-date entry: clears what bookingAmounts left owed against cash. */
export const exchangeAmounts = (cashCents) => ({ [ACCOUNTS.CASH]: cashCents, [owedAccount(cashCents)]: -cashCents })

const owedAccount = (cashCents) => (cashCents < 0 ? ACCOUNTS.CASH_PAYABLE : ACCOUNTS.CASH_RECEIVABLE)

/**
 * The states an order moves through now: ALLOCATED once every fill is allocated, SETTLED once
 * every fill has settled.
 *
 * @param {{ fills: number, attempted: number, settled: number }} counts
 */
export function orderProgress(status, { fills, attempted, settled }) {
  const steps = []
  if (status === 'FILLED' && attempted === fills) steps.push('ALLOCATED')
  if ((steps.at(-1) ?? status) === 'ALLOCATED' && settled === fills) steps.push('SETTLED')
  return steps
}
