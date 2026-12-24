import { applyRate, sumCents, toCents } from './money.js'
import { FEE_SCHEDULE } from './staticData.js'

/**
 * Commission and regulatory fees for one trade: the only fee calculation in the platform.
 *
 * Regulatory fees are on sales only. The TAF is per unit with a per-trade cap; the SEC fee is a
 * rate on notional. Neither applies to margined contracts, which are not securities.
 */
export function computeFees({ side, qty, grossCents, assetClass = 'EQUITY', feeSchedule = FEE_SCHEDULE }) {
  const { commissionPerContract, commissionRate, tafPerContract } = feeSchedule
  const perContract = commissionPerContract?.[assetClass]
  const rate = commissionRate?.[assetClass]
  const commissionCents =
    perContract != null
      ? toCents(qty * perContract)
      : rate != null
        ? applyRate(grossCents, rate)
        : Math.max(toCents(qty * feeSchedule.commissionPerShare), toCents(feeSchedule.commissionMinimum))

  const regulated = side === 'SELL' && !['FUTURE', 'FORWARD', 'CFD'].includes(assetClass)
  const secFeeCents = regulated ? applyRate(grossCents, feeSchedule.secFeeRate) : 0
  const tafRate = assetClass === 'OPTION' ? tafPerContract : feeSchedule.tafPerShare
  const tafFeeCents = regulated ? Math.min(toCents(qty * tafRate), toCents(feeSchedule.tafMaximum)) : 0

  return { commissionCents, secFeeCents, tafFeeCents, totalCents: sumCents([commissionCents, secFeeCents, tafFeeCents]) }
}

/**
 * Fees for one fill of an order that may take several. Minimums and caps are per order, so a
 * fill is charged what the order owes so far less what earlier fills already paid.
 *
 * @param {object} fill as `computeFees` takes
 * @param {{ qty: number, grossCents: number }} prior what the order had filled before
 */
export function fillFees(fill, prior) {
  const total = computeFees({ ...fill, qty: prior.qty + fill.qty, grossCents: prior.grossCents + fill.grossCents })
  const paid = prior.qty > 0 ? computeFees({ ...fill, ...prior }) : { commissionCents: 0, secFeeCents: 0, tafFeeCents: 0 }
  const commissionCents = total.commissionCents - paid.commissionCents
  const regulatoryCents = total.secFeeCents + total.tafFeeCents - paid.secFeeCents - paid.tafFeeCents
  return { commissionCents, regulatoryCents, totalCents: commissionCents + regulatoryCents }
}
