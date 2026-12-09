import { ORDER_COLUMNS, toApiOrder, toApiOrderEvent, fromMicros } from '../orders/orderShape.js'
import { ACCOUNTS } from '../posttrade/ledger.js'

/**
 * Read-only tools the research copilot can call, declared in the JSON-schema shape MCP and
 * tool-calling APIs use. Every tool reads Postgres inside a READ ONLY transaction, so even a
 * bug here cannot write: Postgres refuses it.
 */
export const COPILOT_TOOLS = [
  {
    name: 'get_order_details',
    description: 'Current state of one order: symbol, side, quantity, limit, filled quantity, status.',
    parameters: { type: 'object', properties: { orderId: { type: 'string', format: 'uuid' } }, required: ['orderId'] },
  },
  {
    name: 'get_order_audit_trail',
    description: 'Every recorded state change of one order, in order, with the actor and any reasons.',
    parameters: { type: 'object', properties: { orderId: { type: 'string', format: 'uuid' } }, required: ['orderId'] },
  },
  {
    name: 'get_account_positions',
    description: 'Ledger cash balance and share positions held by one account.',
    parameters: { type: 'object', properties: { accountId: { type: 'string' } }, required: ['accountId'] },
  },
]

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Run one declared tool.
 *
 * @param {string} name
 * @param {object} params
 * @param {{ pg: object }} context
 * @returns {Promise<object>} the data, or `{ found: false }` — never invented values
 */
export async function executeCopilotTool(name, params = {}, { pg } = {}) {
  if (!pg) throw new Error('Copilot tools read Postgres, and none is configured')
  return pg.transaction(async (tx) => {
    await tx.query('SET TRANSACTION READ ONLY')
    switch (name) {
      case 'get_order_details': {
        if (!UUID.test(params.orderId ?? '')) return { found: false, orderId: params.orderId }
        const rows = await tx.query(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1`, [params.orderId])
        return rows[0] ? { found: true, order: toApiOrder(rows[0]) } : { found: false, orderId: params.orderId }
      }
      case 'get_order_audit_trail': {
        if (!UUID.test(params.orderId ?? '')) return { found: false, orderId: params.orderId }
        const rows = await tx.query('SELECT * FROM order_events WHERE order_id = $1 ORDER BY sequence', [params.orderId])
        return { found: rows.length > 0, orderId: params.orderId, events: rows.map(toApiOrderEvent) }
      }
      case 'get_account_positions': {
        const [account] = await tx.query('SELECT id FROM accounts WHERE id = $1', [params.accountId])
        if (!account) return { found: false, accountId: params.accountId }
        const [cash] = await tx.query(
          `SELECT COALESCE(sum(debit_cents - credit_cents), 0)::bigint AS cents
             FROM journal_lines WHERE account_id = $1 AND ledger_code = $2`,
          [params.accountId, ACCOUNTS.CASH],
        )
        const positions = await tx.query(
          'SELECT symbol, quantity, avg_cost_micros FROM positions WHERE account_id = $1 AND quantity <> 0 ORDER BY symbol',
          [params.accountId],
        )
        return {
          found: true,
          accountId: params.accountId,
          // Movements posted to the ledger only; the paper starting balance is configuration.
          ledgerCashCents: Number(cash.cents),
          positions: positions.map((p) => ({
            symbol: p.symbol,
            quantity: Number(p.quantity),
            avgCost: fromMicros(p.avg_cost_micros),
          })),
        }
      }
      default:
        throw new Error(`Unknown copilot tool: ${name}`)
    }
  })
}
