import { Router } from 'express'
import { createHash } from 'node:crypto'
import { validate } from '../middleware/validate.js'
import { httpError } from '../middleware/errors.js'
import { amendOrderBody, cancelOrderBody, createOrderBody, listOrdersQuery, orderIdParam } from '../schemas/requests.js'
import { heldSymbols } from '../books/exposure.js'
import { quoteAt } from '../execution/quoteModel.js'
import { marketOf } from '../instruments/quotes.js'
import { nextSessionClose } from '../posttrade/calendar.js'
import { amendOrder, cancelOrder } from '../orders/changeOrder.js'
import { judgeOrder } from '../orders/judge.js'
import { haltInForce } from '../orders/tradingHalt.js'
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
 * @param {object|null} [deps.quotes] prices, from instruments/quotes.js
 * @param {object|null} [deps.tickStore] see ticks/duckdbTickStore.js; without it only the cost route 503s
 */
export function ordersRouter({ pg = null, quotes = null, tickStore = null } = {}) {
  const router = Router()

  /**
   * Prices for the order and everything its account holds. Read outside the transaction: market
   * data is a different store, and an input to the decision, not state the transaction protects.
   */
  const loadQuotes = async (accountId, symbol) => quotes.get([symbol, ...(await heldSymbols(pg, accountId))], { statsFor: symbol })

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

      const prices = await loadQuotes(order.accountId, order.symbol)
      const result = await pg.transaction((tx) => submitOrder(tx, { order, idempotencyKey, requestHash, quotes: prices }))

      if (result.replay) res.set('Idempotent-Replay', 'true')
      return res.status(result.status).json(result.body)
    } catch (err) {
      return next(err)
    }
  })

  router.post('/:id/cancel', validate(cancelOrderBody), async (req, res, next) => {
    try {
      res.json({ order: await cancelOrder(pg, parseOrderId(req.params), { actor: API_ACTOR, reason: req.body.reason }) })
    } catch (err) {
      next(err)
    }
  })

  router.patch('/:id', validate(amendOrderBody), async (req, res, next) => {
    try {
      const { order, risk } = await amendOrder(pg, loadQuotes, parseOrderId(req.params), req.body, { actor: API_ACTOR })
      const { decision, reasons } = risk
      if (decision === 'ACCEPT') return res.json({ order, risk: { decision, reasons } })
      return res.status(422).json({ error: reasons[0], kind: 'risk_rejected', order, risk: { decision, reasons } })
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

  /**
   * What the order cost to trade. Fills reach the tick store just after they happen, so
   * `pending` says when it has not caught up with the order yet.
   */
  router.get('/:id/cost', async (req, res, next) => {
    try {
      const id = parseOrderId(req.params)
      const order = await pg.one(`SELECT filled_quantity FROM orders WHERE id = $1`, [id])
      if (!order) throw httpError(404, `Order ${id} not found`, { kind: 'not_found' })
      const unavailable = (cause) => httpError(503, 'Trading costs are unavailable: the tick store did not answer', { kind: 'unavailable', cause })
      if (!tickStore) throw unavailable()
      const [cost = null] = await tickStore.costReport({ orderId: id }).catch((err) => { throw unavailable(err) })
      return res.json({ cost, pending: (cost?.quantity ?? 0) < Number(order.filled_quantity) })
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
async function submitOrder(tx, { order, idempotencyKey, requestHash, quotes }) {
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

  const halt = await haltInForce(tx)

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

  if (order.lotIds) {
    const problem = await lotProblem(tx, order)
    if (problem) return { status: 422, body: { error: problem, kind: 'invalid_lots' } }
  }

  const assetClass = quotes.get(order.symbol)?.instrument.assetClass
  const created = await tx.one(
    `INSERT INTO orders (id, client_order_id, account_id, symbol, side, order_type, time_in_force,
                         quantity, limit_price, status, version, created_by, expires_at, lot_ids)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, 'NEW', 1, $9, $10, $11)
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
      order.timeInForce === 'DAY' ? nextSessionClose(new Date(), assetClass) : null,
      order.lotIds ?? null,
    ],
  )
  await recordOrderEvent(tx, created, {
    eventType: 'ORDER_NEW',
    fromStatus: null,
    toStatus: 'NEW',
    actor: API_ACTOR,
  })

  const pending = await transitionOrder(tx, created, 'PENDING_RISK', { actor: 'pre-trade-risk' })

  const { risk, facts } = await judgeOrder(tx, order, quotes, { haltReason: halt?.reason })
  const accepted = risk.decision === 'ACCEPT'
  if (accepted) {
    const arrival = quoteAt(marketOf(quotes.get(order.symbol)), new Date())
    await tx.query('UPDATE orders SET reserved_cents = $1, arrival_mid = $2 WHERE id = $3', [
      risk.reservedCents, toMicros(arrival.mid), pending.id,
    ])
  }
  const final = await transitionOrder(tx, pending, accepted ? 'WORKING' : 'REJECTED', {
    actor: 'pre-trade-risk',
    payload: facts,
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

/** Why the named tax lots cannot cover the sale, or null when they can. */
async function lotProblem(tx, { accountId, symbol, quantity, lotIds }) {
  const lots = await tx.query(
    `SELECT id, remaining FROM tax_lots WHERE id = ANY($1::uuid[]) AND account_id = $2 AND symbol = $3 AND remaining > 0`,
    [lotIds, accountId, symbol],
  )
  if (lots.length < new Set(lotIds).size) return `Some of those lots are not open ${symbol} lots on this account`
  const held = lots.reduce((sum, lot) => sum + Number(lot.remaining), 0)
  return held < quantity ? `Those lots hold ${held} ${symbol}, fewer than the ${quantity} being sold` : null
}

function parseOrderId(params) {
  const parsed = orderIdParam.safeParse(params)
  if (!parsed.success) throw httpError(400, 'Order id must be a UUID', { kind: 'invalid_request' })
  return parsed.data.id
}
