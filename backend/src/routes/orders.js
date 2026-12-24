import { Router } from 'express'
import { createHash } from 'node:crypto'
import { validate } from '../middleware/validate.js'
import { httpError } from '../middleware/errors.js'
import { createOrderBody, listOrdersQuery, orderIdParam } from '../schemas/requests.js'
import { lastClose } from '../data/marketData.js'
import { ACCOUNTS } from '../posttrade/ledger.js'
import { evaluatePreTrade } from '../orders/preTradeRisk.js'
import { recordOrderEvent, transitionOrder } from '../orders/stateMachine.js'
import { ORDER_COLUMNS, toApiOrder, toApiOrderEvent, toMicros } from '../orders/orderShape.js'

/** Who the event log credits with an order change, until there are real users (Phase 7). */
const API_ACTOR = 'api'

/**
 * Order intake and the blotter's read side.
 *
 * Every write runs in one Postgres transaction: the order row, each lifecycle event, the
 * outbox event that tells the rest of the platform, and the idempotency record all commit
 * together or not at all. There is no in-memory fallback: an order that lives in a process
 * Map is gone on restart and invisible to every other instance, which is worse than
 * refusing it.
 *
 * @param {object} deps
 * @param {object|null} deps.pg Postgres handle (db/postgres.js); without it every route 503s
 * @param {object|null} [deps.db] DuckDB handle, for the last close a market order is judged at
 * @param {number} [deps.startingCashCents] paper capital each account starts with
 */
export function ordersRouter({ pg = null, db = null, startingCashCents = 0 } = {}) {
  const router = Router()

  router.use((req, res, next) => {
    if (pg) return next()
    return res.status(503).json({
      error: 'Orders need Postgres: set DATABASE_URL and restart the backend',
      kind: 'unavailable',
    })
  })

  router.post('/', validate(createOrderBody), async (req, res, next) => {
    try {
      const order = req.body
      const headerKey = req.get('idempotency-key')
      if (headerKey !== undefined && (headerKey.length < 1 || headerKey.length > 200)) {
        throw httpError(400, 'Idempotency-Key must be 1–200 characters', { kind: 'invalid_request' })
      }
      // Without a header, the account's own clientOrderId is the key: resending the same
      // order is the commonest retry there is.
      const idempotencyKey = headerKey ?? `${order.accountId}:${order.clientOrderId}`
      const requestHash = createHash('sha256').update(JSON.stringify(order)).digest('hex')

      // Read outside the transaction: DuckDB is a different store, and the close is an input
      // to the decision, not state the transaction protects.
      const referencePrice = order.limitPrice ?? (await lastClose(db, order.symbol))

      const result = await pg.transaction((tx) =>
        submitOrder(tx, { order, idempotencyKey, requestHash, referencePrice, startingCashCents }),
      )

      if (result.replay) res.set('Idempotent-Replay', 'true')
      return res.status(result.status).json(result.body)
    } catch (err) {
      return next(err)
    }
  })

  router.get('/', validate(listOrdersQuery, 'query'), async (req, res, next) => {
    try {
      const { accountId, symbol, status, limit, offset } = req.validatedQuery
      const conditions = []
      const params = []
      for (const [column, value] of [
        ['account_id', accountId],
        ['symbol', symbol],
        ['status', status],
      ]) {
        if (value === undefined) continue
        params.push(value)
        conditions.push(`${column} = $${params.length}`)
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''

      const [{ total }] = await pg.query(`SELECT count(*)::int AS total FROM orders ${where}`, params)
      const rows = await pg.query(
        `SELECT ${ORDER_COLUMNS} FROM orders ${where}
          ORDER BY created_at DESC, id
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      )
      return res.json({ orders: rows.map(toApiOrder), total, limit, offset })
    } catch (err) {
      return next(err)
    }
  })

  router.get('/:id', async (req, res, next) => {
    try {
      const id = parseOrderId(req.params)
      const row = await pg.one(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = $1`, [id])
      if (!row) throw httpError(404, `Order ${id} not found`, { kind: 'not_found' })
      return res.json({ order: toApiOrder(row) })
    } catch (err) {
      return next(err)
    }
  })

  router.get('/:id/events', async (req, res, next) => {
    try {
      const id = parseOrderId(req.params)
      const exists = await pg.one(`SELECT 1 AS ok FROM orders WHERE id = $1`, [id])
      if (!exists) throw httpError(404, `Order ${id} not found`, { kind: 'not_found' })
      const rows = await pg.query(
        `SELECT sequence, event_type, from_status, to_status, actor, payload, occurred_at
           FROM order_events WHERE order_id = $1 ORDER BY sequence`,
        [id],
      )
      return res.json({ events: rows.map(toApiOrderEvent) })
    } catch (err) {
      return next(err)
    }
  })

  return router
}

/**
 * The write path, inside one transaction. Returns `{ status, body, replay? }` rather than
 * writing the response, so an idempotent replay returns exactly what the first call did.
 */
async function submitOrder(tx, { order, idempotencyKey, requestHash, referencePrice, startingCashCents }) {
  // Serialize every submission that shares a key. Without this two concurrent retries both
  // miss the lookup below, both insert, and one fails on the primary key with a 500.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [idempotencyKey])

  const previous = await tx.one(`SELECT request_hash, response_body FROM idempotency_keys WHERE key = $1`, [
    idempotencyKey,
  ])
  if (previous) {
    if (previous.request_hash !== requestHash) {
      return {
        status: 409,
        body: {
          error: 'This idempotency key was already used for a different order',
          kind: 'idempotency_conflict',
        },
      }
    }
    return { ...previous.response_body, replay: true }
  }

  // Lock the account for the rest of the transaction: buying power is read, judged and
  // spent here, and two orders for one account must not both spend the same cash.
  const account = await tx.one(`SELECT id FROM accounts WHERE id = $1 FOR UPDATE`, [order.accountId])
  if (!account) {
    return {
      status: 422,
      body: { error: `Unknown account ${order.accountId}`, kind: 'unknown_account' },
    }
  }

  const duplicate = await tx.one(`SELECT id FROM orders WHERE account_id = $1 AND client_order_id = $2`, [
    order.accountId,
    order.clientOrderId,
  ])
  if (duplicate) {
    return {
      status: 409,
      body: {
        error: `clientOrderId ${order.clientOrderId} is already used on account ${order.accountId}`,
        kind: 'duplicate_client_order_id',
      },
    }
  }

  const created = await tx.one(
    `INSERT INTO orders (id, client_order_id, account_id, symbol, side, order_type, time_in_force,
                         quantity, limit_price, status, version, created_by)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 'NEW', 1, $9)
     RETURNING ${ORDER_COLUMNS}`,
    [
      order.clientOrderId,
      order.accountId,
      order.symbol,
      order.side,
      order.orderType,
      order.timeInForce,
      order.quantity,
      toMicros(order.limitPrice),
      API_ACTOR,
    ],
  )
  await recordOrderEvent(tx, created, {
    eventType: 'ORDER_NEW',
    fromStatus: null,
    toStatus: 'NEW',
    actor: API_ACTOR,
  })

  const pending = await transitionOrder(tx, created, 'PENDING_RISK', { actor: 'pre-trade-risk' })

  const exposure = await accountExposure(tx, order.accountId, order.symbol, startingCashCents)
  const risk = evaluatePreTrade({
    side: order.side,
    quantity: order.quantity,
    price: referencePrice,
    cashCents: exposure.availableCashCents,
    positionQty: exposure.availableQty,
    symbol: order.symbol,
  })

  const accepted = risk.decision === 'ACCEPT'
  const final = await transitionOrder(tx, pending, accepted ? 'WORKING' : 'REJECTED', {
    actor: 'pre-trade-risk',
    payload: {
      decision: risk.decision,
      reasons: risk.reasons,
      alerts: risk.alerts,
      referencePrice,
      notionalCents: risk.notionalCents,
      availableCashCents: exposure.availableCashCents,
      availableQty: exposure.availableQty,
    },
  })

  const response = accepted
    ? { status: 201, body: { order: toApiOrder(final), risk: { decision: risk.decision, reasons: [] } } }
    : {
        status: 422,
        body: {
          error: risk.reasons[0],
          kind: 'risk_rejected',
          order: toApiOrder(final),
          risk: { decision: risk.decision, reasons: risk.reasons },
        },
      }

  await tx.query(
    `INSERT INTO idempotency_keys (key, account_id, request_hash, order_id, response_body)
     VALUES ($1, $2, $3, $4, $5)`,
    [idempotencyKey, order.accountId, requestHash, final.id, JSON.stringify(response)],
  )

  return response
}

/**
 * What the account can still spend and sell.
 *
 * Cash is the paper starting capital plus the account's posted cash movements (ledger
 * account 1000), less what its working limit buys have reserved and what its filled but not yet
 * settled buys will cost. Shares are its position less working and unsettled sells. Working market orders reserve nothing: they
 * carry no price to reserve at, and the venue fills them at once.
 */
async function accountExposure(tx, accountId, symbol, startingCashCents) {
  const row = await tx.one(
    `SELECT
       COALESCE((SELECT sum(debit_cents - credit_cents) FROM journal_lines
                  WHERE account_id = $1 AND ledger_code = $3), 0)::bigint AS ledger_cash_cents,
       COALESCE((SELECT sum(ceil((quantity - filled_quantity) * limit_price / 10000.0))
                   FROM orders
                  WHERE account_id = $1 AND side = 'BUY' AND order_type = 'LIMIT'
                    AND status IN ('WORKING', 'PARTIALLY_FILLED')), 0)::bigint AS reserved_cash_cents,
       COALESCE((SELECT quantity FROM positions WHERE account_id = $1 AND symbol = $2), 0) AS position_qty,
       COALESCE((SELECT sum(quantity - filled_quantity) FROM orders
                  WHERE account_id = $1 AND symbol = $2 AND side = 'SELL'
                    AND status IN ('WORKING', 'PARTIALLY_FILLED')), 0) AS reserved_qty,
       COALESCE(sum(round(u.quantity * u.price / 10000.0) + u.fee_cents)
                  FILTER (WHERE u.side = 'BUY'), 0)::bigint AS unsettled_cash_cents,
       COALESCE(sum(u.quantity) FILTER (WHERE u.side = 'SELL' AND u.symbol = $2), 0) AS unsettled_qty
      FROM (SELECT e.quantity, e.price, e.fee_cents, o.side, o.symbol
              FROM executions e
              JOIN orders o ON o.id = e.order_id
              LEFT JOIN settlements s ON s.execution_id = e.id
             WHERE o.account_id = $1 AND s.status IS DISTINCT FROM 'SETTLED') u`,
    [accountId, symbol, ACCOUNTS.CASH],
  )
  return {
    availableCashCents:
      startingCashCents +
      Number(row.ledger_cash_cents) -
      Number(row.reserved_cash_cents) -
      Number(row.unsettled_cash_cents),
    availableQty: Number(row.position_qty) - Number(row.reserved_qty) - Number(row.unsettled_qty),
  }
}

function parseOrderId(params) {
  const parsed = orderIdParam.safeParse(params)
  if (!parsed.success) throw httpError(400, 'Order id must be a UUID', { kind: 'invalid_request' })
  return parsed.data.id
}
