import { httpError } from '../middleware/errors.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { formatDollars } from '../posttrade/money.js'
import { accountExposure } from './exposure.js'
import { postEntry } from './journal.js'

/**
 * Post each account's opening capital to the ledger, once. An account that already has it is
 * left alone, so changing the setting later affects new accounts and never rewrites a balance.
 */
export async function fundNewAccounts(pg, openingCents) {
  if (openingCents <= 0) return
  await pg.transaction(async (tx) => {
    const accounts = await tx.query('SELECT id FROM accounts ORDER BY id FOR UPDATE')
    const funded = await tx.query(`SELECT reference_id FROM journal_entries WHERE reference_type = 'FUNDING'`)
    const done = new Set(funded.map((r) => r.reference_id))
    for (const { id } of accounts) {
      if (done.has(`OPENING:${id}`)) continue
      await postEntry(tx, {
        accountId: id, type: 'FUNDING', reference: `OPENING:${id}`, description: 'Opening capital',
        amounts: { [ACCOUNTS.CASH]: openingCents, [ACCOUNTS.OPENING_EQUITY]: -openingCents },
      })
    }
  })
}

/**
 * Deposit or withdraw cash. `reference` is the caller's own id for the transfer: sending the
 * same one again returns the first transfer instead of moving the money twice.
 *
 * @returns {Promise<{ transfer: object, replay: boolean }>}
 */
export async function transferCash(pg, quotes, { accountId, direction, amountCents, reference }) {
  return pg.transaction(async (tx) => {
    const account = await tx.one('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [accountId])
    if (!account) throw httpError(404, `Unknown account ${accountId}`, { kind: 'not_found' })
    const key = `${accountId}:${reference}`
    const signed = direction === 'DEPOSIT' ? amountCents : -amountCents

    const previous = (await listTransfers(tx, accountId)).find((t) => t.reference === reference)
    if (previous) {
      if (Math.round(previous.amount * 100) !== signed) {
        throw httpError(409, `Reference ${reference} was already used for a different transfer`, { kind: 'idempotency_conflict' })
      }
      return { transfer: previous, replay: true }
    }

    if (direction === 'WITHDRAWAL') {
      const { availableCents, settledCashCents } = await accountExposure(tx, accountId, quotes)
      const free = Math.max(0, Math.min(availableCents, settledCashCents))
      if (amountCents > free) {
        throw httpError(422, `Only ${formatDollars(free)} is free to withdraw`, { kind: 'insufficient_cash' })
      }
    }
    await postEntry(tx, {
      accountId, type: 'FUNDING', reference: key, description: direction === 'DEPOSIT' ? 'Deposit' : 'Withdrawal',
      amounts: { [ACCOUNTS.CASH]: signed, [ACCOUNTS.DEPOSITS]: -signed },
    })
    return { transfer: (await listTransfers(tx, accountId)).find((t) => t.reference === reference), replay: false }
  })
}

/** Every deposit and withdrawal, opening capital included, newest first. Withdrawals are negative. */
export async function listTransfers(tx, accountId) {
  const rows = await tx.query(
    `SELECT e.reference_id, e.description, e.posted_at, (l.debit_cents - l.credit_cents) AS cents
       FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
      WHERE e.reference_type = 'FUNDING' AND l.account_id = $1 AND l.ledger_code = $2
      ORDER BY e.posted_at DESC, e.id`,
    [accountId, ACCOUNTS.CASH],
  )
  return rows.map((r) => ({
    reference: r.reference_id.startsWith(`${accountId}:`) ? r.reference_id.slice(accountId.length + 1) : r.reference_id,
    description: r.description,
    amount: Number(r.cents) / 100,
    at: r.posted_at.toISOString(),
  }))
}
