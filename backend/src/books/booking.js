import { isMargined } from '../instruments/instrument.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { roundHalfUp, valueCents } from '../posttrade/money.js'

/** `part` of `whole`'s share of an amount, and exactly all of it when the part is the whole. */
const share = (cents, part, whole) => (part === whole ? cents : roundHalfUp((cents * part) / whole))

/**
 * Take `quantity` out of lots, in the order given. Each lot gives up cost and purchase fees in
 * proportion, and all that is left when it is used up, so no stray cents remain.
 *
 * @param {Array<{ id: string, remaining: number, costCents: number, feeCents: number }>} lots
 * @returns {Array<{ lotId: string, quantity: number, costCents: number, feeCents: number }>}
 */
export function relieveLots(lots, quantity) {
  const taken = []
  let left = quantity
  for (const lot of lots) {
    if (left === 0) break
    const held = Math.abs(lot.remaining)
    const take = Math.min(held, left)
    if (take === 0) continue
    taken.push({
      lotId: lot.id, quantity: take, costCents: share(lot.costCents, take, held), feeCents: share(lot.feeCents, take, held),
    })
    left -= take
  }
  if (left > 0) throw new Error(`The tax lots hold ${left} fewer than the position does`)
  return taken
}

/**
 * Work out everything one trade does to an account's books. Pure.
 *
 * A trade against the position closes some of it first and opens the rest the other way. What
 * is paid for outright goes on the books at cost, per lot, and closing it books the difference
 * as realised P&L. A margined contract puts nothing on the ledger until it is closed or marked:
 * its position carries the notional it was opened or last marked at, and only the difference
 * is ever paid.
 *
 * Costs are signed like the position, so a written option carries the premium received as a
 * negative cost and the same arithmetic covers both directions.
 *
 * @param {object} input
 * @param {object} input.instrument
 * @param {'BUY'|'SELL'} input.side
 * @param {number} input.quantity
 * @param {number} input.price
 * @param {{ commissionCents: number, regulatoryCents: number }} input.fees
 * @param {{ quantity: number, costCents: number }} input.position
 * @param {object[]} input.lots open lots, in the order to use them
 */
export function planTrade({ instrument, side, quantity, price, fees, position, lots }) {
  const buying = side === 'BUY'
  const against = buying ? position.quantity < 0 : position.quantity > 0
  const closedQuantity = against ? Math.min(Math.abs(position.quantity), quantity) : 0
  const openedQuantity = quantity - closedQuantity
  const value = valueCents(quantity, price, instrument.multiplier)
  const closedValue = share(value, closedQuantity, quantity)
  const feesCents = fees.commissionCents + fees.regulatoryCents

  // Cash in for what was closed, and signed cost added for what was opened.
  const closingCash = buying ? -closedValue : closedValue
  const openingCost = buying ? value - closedValue : -(value - closedValue)

  const margined = isMargined(instrument)
  const relief = margined || closedQuantity === 0 ? [] : relieveLots(lots, closedQuantity)
  const relievedCost = margined
    ? share(position.costCents, closedQuantity, Math.abs(position.quantity) || 1)
    : relief.reduce((sum, r) => sum + r.costCents, 0)
  const realisedCents = closedQuantity === 0 ? 0 : closingCash - relievedCost
  const cashCents = (margined ? realisedCents : closingCash - openingCost) - feesCents

  const amounts = {
    [ACCOUNTS.CASH]: cashCents,
    [ACCOUNTS.COMMISSION_EXPENSE]: fees.commissionCents,
    [ACCOUNTS.REGULATORY_FEE_EXPENSE]: fees.regulatoryCents,
    [margined ? ACCOUNTS.CONTRACT_PNL : ACCOUNTS.REALISED_PNL]: -realisedCents,
  }
  if (!margined) amounts[holdingAccount(instrument)] = openingCost - relievedCost

  // The fee splits over the lots by quantity; whatever rounding leaves goes to the last part.
  let feeLeft = feesCents
  let valueLeft = closedValue
  let closedLeft = closedQuantity
  let quantityLeft = quantity
  const closures = relief.map((r) => {
    const cash = share(valueLeft, r.quantity, closedLeft)
    const fee = share(feeLeft, r.quantity, quantityLeft)
    valueLeft -= cash
    feeLeft -= fee
    closedLeft -= r.quantity
    quantityLeft -= r.quantity
    return {
      ...r,
      proceedsCents: buying ? -r.costCents : cash,
      basisCents: buying ? cash : r.costCents,
      closingFeeCents: fee,
    }
  })

  return {
    closedQuantity,
    openedQuantity,
    realisedCents,
    cashCents,
    amounts,
    closures,
    newLot:
      margined || openedQuantity === 0
        ? null
        : { quantity: buying ? openedQuantity : -openedQuantity, costCents: openingCost, feeCents: feeLeft },
    position: {
      quantity: position.quantity + (buying ? quantity : -quantity),
      costCents: position.costCents - relievedCost + openingCost,
    },
  }
}

/** The ledger account a position bought outright is carried in. */
export const holdingAccount = ({ assetClass }) => (assetClass === 'OPTION' ? ACCOUNTS.OPTION_PREMIUM : ACCOUNTS.SECURITIES)
