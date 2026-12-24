import { randomUUID } from 'node:crypto'
import { isMargined, INSTRUMENT_COLUMNS, toInstrument } from '../instruments/instrument.js'
import { intrinsicValue } from '../instruments/pricing.js'
import { findInstruments } from '../instruments/quotes.js'
import { ORDER_COLUMNS } from '../orders/orderShape.js'
import { transitionOrder } from '../orders/stateMachine.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { valueCents } from '../posttrade/money.js'
import { planTrade } from './booking.js'
import { postEntry } from './journal.js'
import { closeLot, getPosition, openLots, openPositions, recordMovement, savePosition } from './positions.js'

const NO_FEES = { commissionCents: 0, regulatoryCents: 0 }

/**
 * Daily settlement of futures, forwards and CFDs: pay the day's gain or collect its loss in cash
 * and carry the position at today's price from here on. Running it again at the same price moves
 * nothing.
 *
 * @returns {Promise<number>} cents paid to the account, negative when collected
 */
export async function markContracts(pg, quotes, accountId) {
  return pg.transaction(async (tx) => {
    await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId])
    let total = 0
    for (const { instrument, quantity, costCents } of await openPositions(tx, accountId)) {
      const price = quotes.get(instrument.symbol)?.price
      if (!isMargined(instrument) || price == null) continue
      const marketCents = valueCents(quantity, price, instrument.multiplier)
      const gain = marketCents - costCents
      if (gain === 0) continue
      await postEntry(tx, {
        accountId, type: 'VARIATION', reference: `${accountId}:${instrument.symbol}:${randomUUID()}`,
        description: `Mark ${quantity} ${instrument.symbol} to ${price}`,
        amounts: { [ACCOUNTS.CASH]: gain, [ACCOUNTS.CONTRACT_PNL]: -gain },
      })
      await savePosition(tx, accountId, instrument, { quantity, costCents: marketCents })
      total += gain
    }
    return total
  })
}

/**
 * Close out contracts that have reached their expiry, in cash: an option for what exercising it
 * would be worth, anything else at the final price. Waits until the close of the expiry date is
 * in the market data.
 *
 * @param {{ pg: object, db: object }} deps
 * @param {string} asOf last business day whose session has closed
 * @returns {Promise<{ expired: string[], waiting: string[] }>}
 */
export async function expireContracts({ pg, db }, asOf) {
  const rows = await pg.query(
    `SELECT ${INSTRUMENT_COLUMNS} FROM instruments WHERE status = 'ACTIVE' AND expires_on <= $1 ORDER BY symbol`,
    [asOf],
  )
  const expired = []
  const waiting = []
  for (const instrument of rows.map(toInstrument)) {
    const { symbol, underlying, priceSymbol, assetClass, expiresOn } = instrument
    const source = underlying ? (await findInstruments(pg, [underlying])).get(underlying).priceSymbol : priceSymbol
    const final = await finalClose(db, source, expiresOn)
    const unbooked = await pg.one(
      `SELECT count(*)::int AS n FROM executions e JOIN orders o ON o.id = e.order_id LEFT JOIN settlements s ON s.execution_id = e.id
        WHERE o.symbol = $1 AND s.execution_id IS NULL`,
      [symbol],
    )
    if (final == null || unbooked.n > 0) {
      waiting.push(symbol)
      continue
    }
    const price = assetClass === 'OPTION' ? intrinsicValue(instrument, final) : final
    await pg.transaction((tx) => expire(tx, instrument, price))
    expired.push(symbol)
  }
  return { expired, waiting }
}

/** The close on a date, or on the last trading day before it, once a bar for that date or later exists. */
async function finalClose(db, symbol, date) {
  const rows = await db.all(
    `SELECT close, ts::DATE::VARCHAR AS day FROM bars WHERE symbol = ? AND bar_size = '1d' ORDER BY ts DESC LIMIT 400`, symbol,
  )
  if (rows.length === 0 || rows[0].day < date) return null
  return rows.find((r) => r.day <= date)?.close ?? null
}

async function expire(tx, instrument, price) {
  const { symbol, expiresOn } = instrument
  const holders = await tx.query(
    `SELECT a.id FROM accounts a JOIN positions p ON p.account_id = a.id
      WHERE p.symbol = $1 AND p.quantity <> 0 ORDER BY a.id FOR UPDATE OF a`,
    [symbol],
  )
  for (const { id: accountId } of holders) {
    const position = await getPosition(tx, accountId, symbol)
    // Expiry is a closing trade at the final price, with no fees.
    const plan = planTrade({
      instrument, side: position.quantity > 0 ? 'SELL' : 'BUY', quantity: Math.abs(position.quantity), price, position, fees: NO_FEES,
      lots: await openLots(tx, accountId, symbol),
    })
    await postEntry(tx, {
      accountId, type: 'EXPIRY', reference: `${accountId}:${symbol}`,
      description: `Expiry of ${position.quantity} ${symbol} at ${price}`, amounts: plan.amounts,
    })
    for (const closure of plan.closures) await closeLot(tx, closure, { reason: 'EXPIRY', closedOn: expiresOn })
    await savePosition(tx, accountId, instrument, plan.position)
    await recordMovement(tx, { accountId, symbol, quantity: -position.quantity, effectiveOn: expiresOn, kind: 'EXPIRY', reference: symbol })
  }
  const orders = await tx.query(
    `SELECT ${ORDER_COLUMNS} FROM orders WHERE symbol = $1 AND status IN ('WORKING', 'PARTIALLY_FILLED') ORDER BY id FOR UPDATE`, [symbol],
  )
  for (const order of orders) {
    await transitionOrder(tx, order, 'EXPIRED', { actor: 'contract-expiry', payload: { reason: 'The contract has expired' } })
  }
  await tx.query(`UPDATE instruments SET status = 'EXPIRED' WHERE symbol = $1`, [symbol])
}
