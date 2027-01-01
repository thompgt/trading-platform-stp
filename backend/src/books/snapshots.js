import { isoDate, marketDate } from '../posttrade/calendar.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { accountExposure, heldSymbols } from './exposure.js'
import { ledgerBalances } from './journal.js'

const dollars = (cents) => cents / 100

/**
 * Everything an account has made and lost since it opened, by source. They add up:
 * equity = net deposits + realised + dividends - fees + unrealised.
 */
function totals(balances, exposure) {
  return {
    equityCents: exposure.equityCents,
    cashCents: exposure.cashCents,
    netDepositsCents: 0 - balances[ACCOUNTS.OPENING_EQUITY] - balances[ACCOUNTS.DEPOSITS],
    realisedCents: 0 - balances[ACCOUNTS.REALISED_PNL] - balances[ACCOUNTS.CONTRACT_PNL],
    dividendsCents: 0 - balances[ACCOUNTS.DIVIDEND_INCOME],
    feesCents: balances[ACCOUNTS.COMMISSION_EXPENSE] + balances[ACCOUNTS.REGULATORY_FEE_EXPENSE],
    unrealisedCents: exposure.positions.reduce((sum, p) => sum + p.unrealisedCents, 0),
  }
}

/** An account's books and market values as of one instant, under its row lock. */
async function readAccount(pg, quotes, accountId, then) {
  const prices = await quotes.get(await heldSymbols(pg, accountId))
  return pg.transaction(async (tx) => {
    await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId])
    const exposure = await accountExposure(tx, accountId, prices)
    return then(tx, exposure, totals(await ledgerBalances(tx, accountId), exposure), prices)
  })
}

const toPosition = (p) => ({
  symbol: p.instrument.symbol,
  name: p.instrument.name,
  assetClass: p.instrument.assetClass,
  quantity: p.quantity,
  multiplier: p.instrument.multiplier,
  price: p.price,
  cost: dollars(p.costCents),
  marketValue: dollars(p.marketCents),
  unrealised: dollars(p.unrealisedCents),
  margin: dollars(p.marginCents),
})

/**
 * Why an account's current books and prices no longer show what it was worth at the end of
 * `asOf`, or null while they still do.
 */
async function movedOn(tx, accountId, asOf, positions, prices) {
  const { changed } = await tx.one(
    `SELECT EXISTS (SELECT 1 FROM position_movements WHERE account_id = $1 AND effective_on > $2::date)
         OR EXISTS (SELECT 1 FROM corporate_action_applications p JOIN corporate_actions a ON a.id = p.action_id
                     WHERE p.account_id = $1 AND a.ex_date > $2::date)
         OR EXISTS (SELECT 1 FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
                     WHERE l.account_id = $1 AND e.reference_type = 'FUNDING'
                       AND (e.posted_at AT TIME ZONE 'America/New_York')::date > $2::date) AS changed`,
    [accountId, asOf],
  )
  if (changed) return 'the account has changed since that day'
  const later = positions.map((p) => p.instrument.symbol).filter((symbol) => {
    const pricedAt = prices.get(symbol)?.asOf
    return pricedAt && isoDate(pricedAt) > asOf
  })
  return later.length > 0 ? `later prices are in for ${later.join(', ')}` : null
}

/**
 * Record what every account is worth at the end of a business day.
 *
 * Only the present can be measured, so an account that has moved on since that day is skipped: a
 * snapshot it already has is kept, and a missing one stays missing. Until then, recording it again
 * replaces it, which lets a repeated close correct a late price.
 *
 * @returns {Promise<{ taken: string[], skipped: Array<{ accountId: string, reason: string, kept: boolean }> }>}
 *   `kept` says whether the day has an earlier snapshot
 */
export async function takeSnapshots({ pg, quotes }, asOf) {
  const accounts = await pg.query('SELECT id FROM accounts ORDER BY id')
  const taken = []
  const skipped = []
  for (const { id } of accounts) {
    const opened = await pg.one(
      `SELECT (min(e.posted_at) AT TIME ZONE 'America/New_York')::date::text AS day
         FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id WHERE l.account_id = $1`,
      [id],
    )
    if (!opened?.day || opened.day > asOf) continue // it did not exist yet on that day
    const skip = await readAccount(pg, quotes, id, async (tx, exposure, t, prices) => {
      const reason = await movedOn(tx, id, asOf, exposure.positions, prices)
      if (reason) {
        const earlier = await tx.one('SELECT 1 AS found FROM portfolio_snapshots WHERE account_id = $1 AND as_of = $2', [id, asOf])
        return { accountId: id, reason, kept: Boolean(earlier) }
      }
      await tx.query(
        `INSERT INTO portfolio_snapshots (account_id, as_of, equity_cents, cash_cents, net_deposits_cents, realised_cents,
                                          dividends_cents, fees_cents, unrealised_cents, positions)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (account_id, as_of) DO UPDATE
           SET equity_cents = EXCLUDED.equity_cents, cash_cents = EXCLUDED.cash_cents, net_deposits_cents = EXCLUDED.net_deposits_cents,
               realised_cents = EXCLUDED.realised_cents, dividends_cents = EXCLUDED.dividends_cents, fees_cents = EXCLUDED.fees_cents,
               unrealised_cents = EXCLUDED.unrealised_cents, positions = EXCLUDED.positions, created_at = now()`,
        [
          id, asOf, t.equityCents, t.cashCents, t.netDepositsCents, t.realisedCents, t.dividendsCents, t.feesCents, t.unrealisedCents,
          JSON.stringify(exposure.positions.map(toPosition)),
        ],
      )
      return null
    })
    if (skip) skipped.push(skip)
    else taken.push(id)
  }
  return { taken, skipped }
}

export async function listSnapshots(pg, accountId) {
  const rows = await pg.query(
    `SELECT as_of::text AS as_of, equity_cents, cash_cents, net_deposits_cents, realised_cents, dividends_cents, fees_cents, unrealised_cents
       FROM portfolio_snapshots WHERE account_id = $1 ORDER BY as_of`,
    [accountId],
  )
  return rows.map((r) => ({
    date: r.as_of, equityCents: Number(r.equity_cents), cashCents: Number(r.cash_cents), netDepositsCents: Number(r.net_deposits_cents),
    realisedCents: Number(r.realised_cents), dividendsCents: Number(r.dividends_cents), feesCents: Number(r.fees_cents),
    unrealisedCents: Number(r.unrealised_cents),
  }))
}

const NOTHING = { equityCents: 0, netDepositsCents: 0, realisedCents: 0, dividendsCents: 0, feesCents: 0, unrealisedCents: 0 }

/**
 * An account now: what it holds, what it can spend, and its P&L since it opened and since the
 * last snapshot of an earlier day.
 */
export async function accountSummary({ pg, quotes, now = () => new Date() }, accountId) {
  return readAccount(pg, quotes, accountId, async (tx, exposure, current) => {
    const today = marketDate(now())
    const previous = (await listSnapshots(tx, accountId)).filter((s) => s.date < today).at(-1)
    const pnlSince = (from) => {
      const change = (key) => dollars(current[key] - from[key])
      return {
        total: dollars(current.equityCents - from.equityCents - (current.netDepositsCents - from.netDepositsCents)),
        realised: change('realisedCents'), unrealised: change('unrealisedCents'),
        dividends: change('dividendsCents'), fees: change('feesCents'),
      }
    }
    return {
      asOf: now().toISOString(),
      equity: dollars(current.equityCents),
      cash: dollars(exposure.cashCents),
      settledCash: dollars(exposure.settledCashCents),
      buyingPower: dollars(Math.max(0, exposure.availableCents)),
      margin: dollars(exposure.marginCents),
      netDeposits: dollars(current.netDepositsCents),
      pnl: pnlSince(NOTHING),
      dayPnl: { since: previous?.date ?? null, ...pnlSince(previous ?? NOTHING) },
      positions: exposure.positions.map(toPosition),
      current,
      today,
    }
  })
}
