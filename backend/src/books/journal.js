import { ACCOUNTS } from '../posttrade/ledger.js'

/**
 * Post one balanced entry to the live ledger, inside the caller's transaction.
 *
 * `amounts` maps ledger codes to signed cents: a debit is positive, a credit negative. An
 * entry that moves nothing is not posted.
 *
 * @returns {Promise<{ id: string|null, lines: object[] }>}
 */
export async function postEntry(tx, { accountId, type, reference, description, amounts }) {
  const lines = Object.entries(amounts)
    .filter(([, cents]) => cents !== 0)
    .map(([account, cents]) => ({ account, debitCents: Math.max(cents, 0), creditCents: Math.max(-cents, 0) }))
  if (lines.length === 0) return { id: null, lines }
  const { id } = await tx.one(
    `INSERT INTO journal_entries (reference_type, reference_id, description) VALUES ($1, $2, $3) RETURNING id`,
    [type, reference, description],
  )
  for (const line of lines) {
    await tx.query(
      `INSERT INTO journal_lines (entry_id, account_id, ledger_code, debit_cents, credit_cents) VALUES ($1, $2, $3, $4, $5)`,
      [id, accountId, line.account, line.debitCents, line.creditCents],
    )
  }
  return { id, lines }
}

/** Every ledger balance of an account in cents, debits positive, as `{ [code]: cents }`. */
export async function ledgerBalances(tx, accountId) {
  const rows = await tx.query(
    `SELECT ledger_code, sum(debit_cents - credit_cents)::bigint AS cents
       FROM journal_lines WHERE account_id = $1 GROUP BY ledger_code`,
    [accountId],
  )
  const balances = Object.fromEntries(Object.values(ACCOUNTS).map((code) => [code, 0]))
  for (const row of rows) balances[row.ledger_code] = Number(row.cents)
  return balances
}

/** Cash counting trades that have been made but not settled. */
export const tradeDateCash = (balances) =>
  balances[ACCOUNTS.CASH] + balances[ACCOUNTS.CASH_RECEIVABLE] + balances[ACCOUNTS.CASH_PAYABLE]
