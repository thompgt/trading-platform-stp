import { INSTRUMENT_COLUMNS, isMargined, toInstrument } from '../instruments/instrument.js'
import { marginCents } from '../instruments/margin.js'
import { valueCents } from '../posttrade/money.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { fromMicros } from '../orders/orderShape.js'
import { ledgerBalances, tradeDateCash } from './journal.js'
import { openPositions } from './positions.js'

/** The symbols an account's valuation needs a price for. */
export async function heldSymbols(pg, accountId) {
  const rows = await pg.query(`SELECT symbol FROM positions WHERE account_id = $1 AND quantity <> 0`, [accountId])
  return rows.map((r) => r.symbol)
}

/**
 * A position at market. Without a price it is carried at cost, and says so with `price: null`.
 *
 * `valueCents` is what the position adds to the account's worth: its market value, or for a
 * margined contract only the gain or loss since it was last settled.
 */
export function valuePosition({ instrument, quantity, costCents }, quote) {
  const price = quote?.price ?? null
  const marketCents = price == null ? costCents : valueCents(quantity, price, instrument.multiplier)
  const unrealisedCents = marketCents - costCents
  return {
    instrument,
    quantity,
    costCents,
    price,
    marketCents,
    unrealisedCents,
    valueCents: isMargined(instrument) ? unrealisedCents : marketCents,
    marginCents: marginCents(instrument, quantity, {
      price: price ?? Math.abs(costCents) / 100 / Math.abs(quantity) / instrument.multiplier,
      underlyingPrice: quote?.underlyingPrice ?? instrument.strike ?? 0,
    }),
  }
}

/**
 * What an account has, and what it can still commit. Call with the account row locked when the
 * answer decides something.
 *
 * Working orders hold the cash pre-trade risk set aside for their unfilled part. Fills not yet
 * in the books count at once, so they cannot be spent or sold twice.
 *
 * @param {object} tx
 * @param {string} accountId
 * @param {Map<string, object>} quotes from `createQuotes().get(...)`
 * @param {{ exceptOrderId?: string }} [options] leave one order's own hold out, when amending it
 */
export async function accountExposure(tx, accountId, quotes, { exceptOrderId = null } = {}) {
  const balances = await ledgerBalances(tx, accountId)
  const positions = (await openPositions(tx, accountId)).map((p) => valuePosition(p, quotes.get(p.instrument.symbol)))
  const working = await tx.query(
    `SELECT symbol, side, sum(quantity - filled_quantity) AS quantity,
            sum(ceil(reserved_cents * (quantity - filled_quantity) / quantity))::bigint AS reserved_cents
       FROM orders
      WHERE account_id = $1 AND status IN ('WORKING', 'PARTIALLY_FILLED') AND id IS DISTINCT FROM $2
      GROUP BY symbol, side`,
    [accountId, exceptOrderId],
  )
  const unbooked = await tx.query(
    `SELECT o.side, e.quantity AS fill_quantity, e.price, e.fee_cents, i.*
       FROM executions e JOIN orders o ON o.id = e.order_id
       JOIN (SELECT ${INSTRUMENT_COLUMNS} FROM instruments) i ON i.symbol = o.symbol
       LEFT JOIN settlements s ON s.execution_id = e.id
      WHERE o.account_id = $1 AND NOT COALESCE(s.booked, false)`,
    [accountId],
  )

  const pending = new Map() // symbol → { BUY, SELL } quantities on their way
  const addPending = (symbol, side, quantity) => {
    const entry = pending.get(symbol) ?? { BUY: 0, SELL: 0 }
    entry[side] += Number(quantity)
    pending.set(symbol, entry)
  }
  let committedCents = 0
  for (const w of working) {
    addPending(w.symbol, w.side, w.quantity)
    committedCents += Number(w.reserved_cents)
  }
  for (const u of unbooked) {
    const instrument = toInstrument(u)
    addPending(u.symbol, u.side, u.fill_quantity)
    if (u.side === 'BUY') {
      const paid = isMargined(instrument) ? 0 : valueCents(Number(u.fill_quantity), fromMicros(u.price), instrument.multiplier)
      committedCents += paid + Number(u.fee_cents)
    }
  }

  const sum = (key) => positions.reduce((total, p) => total + p[key], 0)
  const cashCents = tradeDateCash(balances)
  // A gain on a contract is not cash until the daily mark pays it; a loss is owed already.
  const owedCents = positions.reduce((t, p) => t + (isMargined(p.instrument) ? Math.min(0, p.unrealisedCents) : 0), 0)
  return {
    cashCents,
    settledCashCents: balances[ACCOUNTS.CASH],
    committedCents,
    marginCents: sum('marginCents'),
    availableCents: cashCents - committedCents - sum('marginCents') + owedCents,
    equityCents: cashCents + sum('valueCents'),
    positions,
    positionIn(symbol) {
      const held = positions.find((p) => p.instrument.symbol === symbol)
      const { BUY, SELL } = pending.get(symbol) ?? { BUY: 0, SELL: 0 }
      return { quantity: held?.quantity ?? 0, marginCents: held?.marginCents ?? 0, pendingBuy: BUY, pendingSell: SELL }
    },
  }
}
