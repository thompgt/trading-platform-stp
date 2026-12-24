import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { lastBar } from '../data/marketData.js'
import { findInstruments } from '../instruments/quotes.js'
import { ORDER_COLUMNS, toMicros } from '../orders/orderShape.js'
import { transitionOrder } from '../orders/stateMachine.js'
import { marketDate } from '../posttrade/calendar.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { toCents, valueCents } from '../posttrade/money.js'
import { relieveLots } from './booking.js'
import { postEntry } from './journal.js'
import { closeLot, getPosition, openLots, recordMovement, savePosition } from './positions.js'

const ACTOR = 'corporate-actions'
const round8 = (n) => Math.round(n * 1e8) / 1e8

/**
 * Remember a symbol's splits and dividends. The first version of each is kept: the provider
 * restates old dividends for every later split, so what it says today is not what was paid.
 *
 * @returns {Promise<object[]>} the splits not known before
 */
export async function recordCorporateActions(pg, symbol, { splits, dividends }) {
  const newSplits = []
  for (const s of splits) {
    const added = await pg.query(
      `INSERT INTO corporate_actions (symbol, action_type, ex_date, numerator, denominator)
       VALUES ($1, 'SPLIT', $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
      [symbol, s.exDate, s.numerator, s.denominator],
    )
    if (added.length > 0) newSplits.push(s)
  }
  for (const d of dividends) {
    const restatement = splits.filter((s) => s.exDate > d.exDate).reduce((r, s) => (r * s.numerator) / s.denominator, 1)
    await pg.query(
      `INSERT INTO corporate_actions (symbol, action_type, ex_date, amount_micros)
       VALUES ($1, 'DIVIDEND', $2, $3) ON CONFLICT DO NOTHING`,
      [symbol, d.exDate, toMicros(d.amount * restatement)],
    )
  }
  return newSplits
}

/**
 * Apply every split and dividend that has taken effect to the accounts that held the shares
 * when it did, oldest first. Each is applied to an account once, however often this runs.
 *
 * @returns {Promise<Array<{ symbol, type, exDate, accountId, quantity, cashCents }>>} what was applied now
 */
export async function applyCorporateActions({ pg, db, now = () => new Date() }, { symbol = null } = {}) {
  const today = marketDate(now())
  const actions = await pg.query(
    `SELECT id, symbol, action_type, ex_date::text AS ex_date, numerator, denominator, amount_micros, contracts_adjusted_at
       FROM corporate_actions WHERE ex_date <= $1 AND ($2::text IS NULL OR symbol = $2)
      ORDER BY ex_date, action_type DESC, symbol`,
    [today, symbol],
  )
  const applied = []
  for (const action of actions) {
    if (action.action_type === 'SPLIT' && !action.contracts_adjusted_at) await adjustContracts(pg, action)
    const holders = await pg.query(
      `SELECT m.account_id FROM position_movements m
        WHERE m.symbol = $1 AND m.effective_on < $2
          AND NOT EXISTS (SELECT 1 FROM corporate_action_applications a WHERE a.action_id = $3 AND a.account_id = m.account_id)
          -- A fill on its way into the books would change the holding: wait for it.
          AND NOT EXISTS (SELECT 1 FROM executions e JOIN orders o ON o.id = e.order_id LEFT JOIN settlements s ON s.execution_id = e.id
                           WHERE o.account_id = m.account_id AND o.symbol = m.symbol AND s.execution_id IS NULL)
        GROUP BY m.account_id HAVING sum(m.quantity) <> 0 ORDER BY m.account_id`,
      [action.symbol, action.ex_date, action.id],
    )
    if (holders.length === 0) continue
    const price = (await lastBar(db, action.symbol))?.close ?? null
    for (const { account_id: accountId } of holders) {
      const result = await pg.transaction((tx) => applyToAccount(tx, action, accountId, price))
      if (result) applied.push({ symbol: action.symbol, type: action.action_type, exDate: action.ex_date, accountId, ...result })
    }
  }
  return applied
}

/**
 * A split changes what every contract on the symbol delivers: the strike falls and the units per
 * contract rise by the ratio, which leaves the contract worth the same. Orders placed before the
 * split are priced in the old shares, so they are cancelled.
 */
async function adjustContracts(pg, action) {
  await pg.transaction(async (tx) => {
    const claimed = await tx.one(
      `UPDATE corporate_actions SET contracts_adjusted_at = now() WHERE id = $1 AND contracts_adjusted_at IS NULL RETURNING id`,
      [action.id],
    )
    if (!claimed) return
    await tx.query(
      `UPDATE instruments SET strike_micros = round(strike_micros * $2::numeric / $1::numeric), multiplier = multiplier * $1::numeric / $2::numeric
        WHERE underlying = $3 AND status = 'ACTIVE' AND listed_on < $4 AND (expires_on IS NULL OR expires_on >= $4)`,
      [action.numerator, action.denominator, action.symbol, action.ex_date],
    )
    const orders = await tx.query(
      `SELECT ${ORDER_COLUMNS} FROM orders
        WHERE symbol IN (SELECT symbol FROM instruments WHERE symbol = $1 OR underlying = $1)
          AND status IN ('WORKING', 'PARTIALLY_FILLED') AND (created_at AT TIME ZONE 'America/New_York')::date < $2
        ORDER BY id FOR UPDATE`,
      [action.symbol, action.ex_date],
    )
    for (const order of orders) {
      await transitionOrder(tx, order, 'CANCELLED', {
        actor: ACTOR, payload: { reason: `${action.symbol} split ${Number(action.numerator)}-for-${Number(action.denominator)}` },
      })
    }
  })
}

async function applyToAccount(tx, action, accountId, price) {
  await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId])
  const { quantity } = await tx.one(
    `SELECT COALESCE(sum(quantity), 0) AS quantity FROM position_movements WHERE account_id = $1 AND symbol = $2 AND effective_on < $3`,
    [accountId, action.symbol, action.ex_date],
  )
  const held = Number(quantity)
  const [claimed] = await tx.query(
    `INSERT INTO corporate_action_applications (action_id, account_id, quantity) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING action_id`,
    [action.id, accountId, held],
  )
  if (!claimed) return null

  const cashCents =
    action.action_type === 'DIVIDEND' ? await payDividend(tx, action, accountId, held) : await split(tx, action, accountId, held, price)
  await tx.query('UPDATE corporate_action_applications SET cash_cents = $1 WHERE action_id = $2 AND account_id = $3', [
    cashCents, action.id, accountId,
  ])
  await insertOutboxEvent(tx, {
    topic: TOPICS.SETTLEMENT_EVENTS, aggregateType: 'corporate_action', aggregateId: action.id, eventType: `${action.action_type}_APPLIED`,
    payload: { accountId, symbol: action.symbol, exDate: action.ex_date, quantity: held, cashCents },
  })
  return { quantity: held, cashCents }
}

async function payDividend(tx, action, accountId, held) {
  const amount = Number(action.amount_micros) / 1e6
  const cents = valueCents(held, amount)
  await postEntry(tx, {
    accountId, type: 'DIVIDEND', reference: `${action.id}:${accountId}`,
    description: `Dividend on ${held} ${action.symbol} at ${amount}, ex ${action.ex_date}`,
    amounts: { [ACCOUNTS.CASH]: cents, [ACCOUNTS.DIVIDEND_INCOME]: -cents },
  })
  return cents
}

/** Multiply the shares held at the open, keep their cost, and pay out any fraction of a share. */
async function split(tx, action, accountId, held, price) {
  const { symbol, ex_date: exDate } = action
  const instrument = (await findInstruments(tx, [symbol])).get(symbol)
  const ratio = Number(action.numerator) / Number(action.denominator)
  const whole = Math.floor(round8(held * ratio))
  const position = await getPosition(tx, accountId, symbol)
  const target = position.quantity + whole - held

  // A lot counts for what it held at the open, including shares sold from it since.
  const lots = await tx.query(
    `SELECT l.id, l.quantity, l.remaining,
            l.remaining + COALESCE((SELECT sum(c.quantity) FROM lot_closures c WHERE c.lot_id = l.id AND c.closed_on >= $3), 0) AS at_open
       FROM tax_lots l WHERE l.account_id = $1 AND l.symbol = $2 AND l.opened_on < $3`,
    [accountId, symbol, exDate],
  )
  for (const lot of lots) {
    const remaining = round8(Number(lot.remaining) + Number(lot.at_open) * (ratio - 1))
    await tx.query('UPDATE tax_lots SET quantity = $1, remaining = $2 WHERE id = $3', [
      Math.max(round8(Number(lot.quantity) * ratio), remaining), remaining, lot.id,
    ])
  }

  const adjusted = await openLots(tx, accountId, symbol)
  const fraction = round8(adjusted.reduce((sum, lot) => sum + lot.remaining, 0) - target)
  let relieved = 0
  let cents = 0
  if (fraction > 0) {
    if (price == null) throw new Error(`No price to pay out ${fraction} ${symbol} left by its split`)
    cents = toCents(fraction * price)
    let cashLeft = cents
    const taken = relieveLots(adjusted, fraction)
    for (const [i, part] of taken.entries()) {
      const proceedsCents = i === taken.length - 1 ? cashLeft : Math.round((cents * part.quantity) / fraction)
      cashLeft -= proceedsCents
      relieved += part.costCents
      await closeLot(tx, { ...part, proceedsCents, basisCents: part.costCents, closingFeeCents: 0 }, { reason: 'CASH_IN_LIEU', closedOn: exDate })
    }
    await postEntry(tx, {
      accountId, type: 'CORPORATE_ACTION', reference: `${action.id}:${accountId}`,
      description: `Cash for ${fraction} ${symbol} left by its split`,
      amounts: { [ACCOUNTS.CASH]: cents, [ACCOUNTS.SECURITIES]: -relieved, [ACCOUNTS.REALISED_PNL]: relieved - cents },
    })
  }
  await savePosition(tx, accountId, instrument, { quantity: target, costCents: position.costCents - relieved })
  await recordMovement(tx, { accountId, symbol, quantity: whole - held, effectiveOn: exDate, kind: 'SPLIT', reference: action.id })
  return cents
}

/** Splits and dividends an account has received, newest first. */
export async function listApplied(pg, accountId) {
  const rows = await pg.query(
    `SELECT a.symbol, a.action_type, a.ex_date::text AS ex_date, a.numerator, a.denominator, a.amount_micros, p.quantity, p.cash_cents
       FROM corporate_action_applications p JOIN corporate_actions a ON a.id = p.action_id
      WHERE p.account_id = $1 ORDER BY a.ex_date DESC, a.symbol LIMIT 500`,
    [accountId],
  )
  return rows.map((r) => ({
    symbol: r.symbol, type: r.action_type, exDate: r.ex_date, quantity: Number(r.quantity), cash: Number(r.cash_cents) / 100,
    ...(r.action_type === 'SPLIT'
      ? { ratio: `${Number(r.numerator)}:${Number(r.denominator)}` }
      : { amount: Number(r.amount_micros) / 1e6 }),
  }))
}
