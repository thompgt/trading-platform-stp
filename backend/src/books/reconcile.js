import { diagnoseOpsBreak } from '../agents/opsAgent.js'
import { insertOutboxEvent } from '../db/outbox.js'
import { TOPICS } from '../events/topics.js'
import { insertBreak } from '../stores/breakStore.js'

export const RECONCILIATION_ACTOR = 'reconciliation-engine'

/**
 * Each check compares two records of the same thing that are written separately, and returns
 * the rows where they differ. `$1` is the account.
 */
const CHECKS = [
  {
    name: 'POSITIONS_VS_FILLS',
    breakType: 'CUSTODIAN_POSITION_BREAK',
    sql: `WITH fills AS (
            SELECT o.symbol, sum(CASE o.side WHEN 'BUY' THEN e.quantity ELSE -e.quantity END) AS quantity
              FROM settlements s JOIN executions e ON e.id = s.execution_id JOIN orders o ON o.id = e.order_id
             WHERE s.account_id = $1 AND s.booked GROUP BY o.symbol
          ), other AS (
            SELECT symbol, sum(quantity) AS quantity FROM position_movements WHERE account_id = $1 AND kind <> 'TRADE' GROUP BY symbol
          ), held AS (SELECT symbol, quantity FROM positions WHERE account_id = $1)
          SELECT symbol, COALESCE(held.quantity, 0) AS actual, COALESCE(fills.quantity, 0) + COALESCE(other.quantity, 0) AS expected
            FROM held FULL JOIN fills USING (symbol) FULL JOIN other USING (symbol)
           WHERE COALESCE(held.quantity, 0) <> COALESCE(fills.quantity, 0) + COALESCE(other.quantity, 0)`,
  },
  {
    name: 'POSITIONS_VS_LOTS',
    breakType: 'CUSTODIAN_POSITION_BREAK',
    sql: `WITH lots AS (
            SELECT symbol, sum(remaining) AS quantity, sum(cost_cents) AS cost FROM tax_lots WHERE account_id = $1 GROUP BY symbol
          ), held AS (
            SELECT p.symbol, p.quantity, p.cost_cents AS cost FROM positions p JOIN instruments i ON i.symbol = p.symbol
             WHERE p.account_id = $1 AND i.asset_class NOT IN ('FUTURE', 'FORWARD', 'CFD')
          )
          SELECT symbol, COALESCE(lots.quantity, 0) AS actual, COALESCE(held.quantity, 0) AS expected,
                 COALESCE(lots.cost, 0) AS actual_cents, COALESCE(held.cost, 0) AS expected_cents
            FROM held FULL JOIN lots USING (symbol)
           WHERE COALESCE(lots.quantity, 0) <> COALESCE(held.quantity, 0) OR COALESCE(lots.cost, 0) <> COALESCE(held.cost, 0)`,
  },
  {
    name: 'LEDGER_VS_POSITION_COST',
    breakType: 'LEDGER_BREAK',
    sql: `WITH held AS (
            SELECT CASE i.asset_class WHEN 'OPTION' THEN '1250' ELSE '1200' END AS code, sum(p.cost_cents) AS cents
              FROM positions p JOIN instruments i ON i.symbol = p.symbol
             WHERE p.account_id = $1 AND i.asset_class NOT IN ('FUTURE', 'FORWARD', 'CFD') GROUP BY 1
          ), ledger AS (
            SELECT ledger_code AS code, sum(debit_cents - credit_cents) AS cents
              FROM journal_lines WHERE account_id = $1 AND ledger_code IN ('1200', '1250') GROUP BY 1
          )
          SELECT 'ledger ' || code AS symbol, COALESCE(ledger.cents, 0) AS actual_cents, COALESCE(held.cents, 0) AS expected_cents
            FROM held FULL JOIN ledger USING (code) WHERE COALESCE(ledger.cents, 0) <> COALESCE(held.cents, 0)`,
  },
  {
    name: 'UNSETTLED_CASH',
    breakType: 'LEDGER_BREAK',
    sql: `SELECT 'unsettled cash' AS symbol, actual_cents, expected_cents FROM
            (SELECT COALESCE(sum(debit_cents - credit_cents), 0) AS actual_cents FROM journal_lines
              WHERE account_id = $1 AND ledger_code IN ('1100', '2000')) l,
            (SELECT COALESCE(sum(CASE o.side WHEN 'BUY' THEN -s.net_cash_cents ELSE s.net_cash_cents END), 0) AS expected_cents
               FROM settlements s JOIN orders o ON o.id = s.order_id
              WHERE s.account_id = $1 AND s.booked AND s.status <> 'SETTLED') s
          WHERE actual_cents <> expected_cents`,
  },
  {
    name: 'SETTLED_CASH',
    breakType: 'LEDGER_BREAK',
    sql: `SELECT 'settled cash' AS symbol, actual_cents, expected_cents FROM
            (SELECT COALESCE(sum(l.debit_cents - l.credit_cents), 0) AS actual_cents
               FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
              WHERE l.account_id = $1 AND l.ledger_code = '1000' AND e.reference_type IN ('TRADE', 'SETTLEMENT')) l,
            (SELECT COALESCE(sum(CASE WHEN o.side = 'BUY' AND i.asset_class NOT IN ('FUTURE', 'FORWARD', 'CFD')
                                      THEN -s.net_cash_cents ELSE s.net_cash_cents END), 0) AS expected_cents
               FROM settlements s JOIN orders o ON o.id = s.order_id JOIN instruments i ON i.symbol = o.symbol
              WHERE s.account_id = $1 AND s.status = 'SETTLED') s
          WHERE actual_cents <> expected_cents`,
  },
]

/**
 * Reconcile every account's books and raise a break for each difference, for a person to decide.
 * Running it again for the same day replaces the result and does not repeat a break.
 *
 * @returns {Promise<Array<{ accountId: string, reconciled: boolean, checks: object[] }>>}
 */
export async function reconcileAccounts(pg, asOf) {
  const results = []
  for (const { id: accountId } of await pg.query('SELECT id FROM accounts ORDER BY id')) {
    results.push(await pg.transaction(async (tx) => {
      await tx.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [accountId])
      const checks = []
      for (const { name, breakType, sql } of CHECKS) {
        const differences = (await tx.query(sql, [accountId])).map((row) => ({
          item: row.symbol,
          ...(row.actual == null ? {} : { actual: Number(row.actual), expected: Number(row.expected) }),
          ...(row.actual_cents == null ? {} : { actualCents: Number(row.actual_cents), expectedCents: Number(row.expected_cents) }),
        }))
        checks.push({ name, passed: differences.length === 0, differences })
        for (const difference of differences) await raise(tx, { accountId, asOf, check: name, breakType, ...difference })
      }
      const reconciled = checks.every((c) => c.passed)
      await tx.query(
        `INSERT INTO reconciliations (account_id, as_of, reconciled, checks) VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, as_of) DO UPDATE SET reconciled = EXCLUDED.reconciled, checks = EXCLUDED.checks, created_at = now()`,
        [accountId, asOf, reconciled, JSON.stringify(checks)],
      )
      return { accountId, reconciled, checks }
    }))
  }
  return results
}

async function raise(tx, { accountId, asOf, check, breakType, item, ...figures }) {
  const id = `REC-${asOf}-${accountId}-${check}-${item}`.replaceAll(' ', '-').slice(0, 100)
  if (await tx.one('SELECT 1 AS ok FROM ops_breaks WHERE id = $1', [id])) return
  const facts = { id, breakType, reportedBy: RECONCILIATION_ACTOR, accountId, asOf, check, symbol: item, ...figures }
  const diagnosis = await diagnoseOpsBreak(facts, { useLlm: false })
  const record = await insertBreak(tx, { ...facts, diagnosis })
  await insertOutboxEvent(tx, {
    topic: TOPICS.OPS_BREAKS, aggregateType: 'ops_break', aggregateId: id, eventType: 'RECON_BREAK_DETECTED', payload: { break: record },
  })
}

export async function listReconciliations(pg, accountId, limit = 30) {
  const rows = await pg.query(
    `SELECT as_of::text AS as_of, reconciled, checks, created_at FROM reconciliations
      WHERE account_id = $1 ORDER BY as_of DESC LIMIT $2`,
    [accountId, limit],
  )
  return rows.map((r) => ({ date: r.as_of, reconciled: r.reconciled, checks: r.checks, at: r.created_at.toISOString() }))
}
