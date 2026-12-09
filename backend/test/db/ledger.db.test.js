import { it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { describeDb, freshDatabase } from './harness.js'

/**
 * The journal's rules are enforced by the database (migrations/003), so they are tested
 * against it: a caller that skips the application code must still be unable to post an
 * unbalanced entry or rewrite history.
 */
describeDb('ledger schema rules', () => {
  let db

  beforeAll(async () => {
    db = await freshDatabase()
    await db.pg.query(`INSERT INTO accounts (id, name) VALUES ('ACC-1', 'Paper account')`)
  })

  afterAll(async () => {
    await db?.drop()
  })

  /** Post one entry with the given [ledgerCode, debit, credit] lines, in one transaction. */
  function post(lines, { referenceType = 'TRADE', referenceId = randomUUID() } = {}) {
    return db.pg.transaction(async (tx) => {
      const entry = await tx.one(
        `INSERT INTO journal_entries (reference_type, reference_id, description)
         VALUES ($1, $2, 'test') RETURNING id`,
        [referenceType, referenceId],
      )
      for (const [code, debit, credit] of lines) {
        await tx.query(
          `INSERT INTO journal_lines (entry_id, account_id, ledger_code, debit_cents, credit_cents)
           VALUES ($1, 'ACC-1', $2, $3, $4)`,
          [entry.id, code, debit, credit],
        )
      }
      return entry.id
    })
  }

  it('commits a balanced entry', async () => {
    const id = await post([
      ['1200', 1_500_000, 0],
      ['5000', 750, 0],
      ['1000', 0, 1_500_750],
    ])
    const [{ n }] = await db.pg.query(`SELECT count(*)::int AS n FROM journal_lines WHERE entry_id = $1`, [id])
    expect(n).toBe(3)
  })

  it('rejects an unbalanced entry at commit, leaving nothing behind', async () => {
    const reference = randomUUID()
    await expect(post([['1200', 100, 0], ['1000', 0, 99]], { referenceId: reference })).rejects.toThrow(
      /does not balance/,
    )
    const rows = await db.pg.query(`SELECT 1 FROM journal_entries WHERE reference_id = $1`, [reference])
    expect(rows).toHaveLength(0)
  })

  it('rejects an entry with a single line, or with none', async () => {
    await expect(post([['1000', 100, 0]])).rejects.toThrow(/needs at least two/)
    await expect(post([])).rejects.toThrow(/needs at least two/)
  })

  it('refuses to post the same reference twice', async () => {
    const referenceId = randomUUID()
    await post([['1200', 100, 0], ['1000', 0, 100]], { referenceId })
    await expect(post([['1200', 100, 0], ['1000', 0, 100]], { referenceId })).rejects.toThrow(
      /journal_entry_reference_unique/,
    )
  })

  it('refuses a line on an account outside the chart', async () => {
    await expect(post([['9999', 100, 0], ['1000', 0, 100]])).rejects.toThrow(/foreign key/)
  })

  it('refuses to update, delete or truncate posted lines and entries', async () => {
    const id = await post([['1200', 100, 0], ['1000', 0, 100]])

    await expect(db.pg.query(`UPDATE journal_lines SET debit_cents = 1 WHERE entry_id = $1`, [id])).rejects.toThrow(
      /append-only/,
    )
    await expect(db.pg.query(`DELETE FROM journal_lines WHERE entry_id = $1`, [id])).rejects.toThrow(/append-only/)
    await expect(db.pg.query(`DELETE FROM journal_entries WHERE id = $1`, [id])).rejects.toThrow(/append-only/)
    await expect(db.pg.query(`TRUNCATE journal_lines`)).rejects.toThrow(/append-only/)
    await expect(db.pg.query(`TRUNCATE journal_entries CASCADE`)).rejects.toThrow(/append-only/)
  })

  it('refuses an order for an account that does not exist', async () => {
    await expect(
      db.pg.query(
        `INSERT INTO orders (id, client_order_id, account_id, symbol, side, order_type, quantity, created_by)
         VALUES ($1, 'c-1', 'NO-SUCH-ACCOUNT', 'AAPL', 'BUY', 'MARKET', 10, 'test')`,
        [randomUUID()],
      ),
    ).rejects.toThrow(/orders_account_fk/)
  })
})
