/**
 * The API description, `GET /api/openapi.json`.
 *
 * Request shapes are generated from the zod schemas that validate the requests, so the document
 * cannot promise something the API refuses. The list of operations is written by hand;
 * test/openapi.test.js fails when it and the mounted routes disagree.
 */
import { readFileSync } from 'node:fs'
import { Router } from 'express'
import { z } from 'zod'
import { ASSET_CLASSES } from './instruments/instrument.js'
import * as requests from './schemas/requests.js'
import { decideBreakBody, reportBreakBody } from './routes/ops.js'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** A zod schema as JSON Schema, describing what a caller sends (before defaults and transforms). */
function jsonSchema(schema) {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
    override: ({ zodSchema, jsonSchema: out }) => {
      if (zodSchema._zod.def.type === 'date') Object.assign(out, { type: 'string', format: 'date-time' })
    },
  })
  return rest
}

const text = { type: 'string' }
const num = { type: 'number' }
const nullable = (type) => ({ type: [type, 'null'] })
const time = { type: 'string', format: 'date-time' }
const ref = (name) => ({ $ref: `#/components/schemas/${name}` })
const list = (name) => ({ type: 'array', items: ref(name) })
const object = (properties) => ({ type: 'object', properties })

const schemas = {
  Error: {
    ...object({ error: text, kind: text, details: { type: 'array', items: text }, requestId: text }),
    required: ['error'],
  },
  Order: object({
    id: { type: 'string', format: 'uuid' }, clientOrderId: text, accountId: text, symbol: text,
    side: { enum: ['BUY', 'SELL'] }, orderType: { enum: ['MARKET', 'LIMIT'] },
    timeInForce: { enum: ['DAY', 'IOC', 'FOK', 'GTC'] },
    quantity: num, limitPrice: nullable('number'), status: { enum: requests.ORDER_STATUSES },
    filledQuantity: num, avgFillPrice: nullable('number'), arrivalPrice: nullable('number'), expiresAt: { type: ['string', 'null'], format: 'date-time' },
    lotIds: { type: ['array', 'null'], items: text }, version: { type: 'integer' },
    createdAt: time, updatedAt: time,
  }),
  OrderEvent: object({
    sequence: { type: 'integer' }, eventType: text, fromStatus: nullable('string'), toStatus: nullable('string'),
    actor: text, payload: { type: 'object' }, occurredAt: time,
  }),
  OrderCost: {
    ...object({
      orderId: { type: 'string', format: 'uuid' }, symbol: text, side: { enum: ['BUY', 'SELL'] }, quantity: num, avgPrice: num,
      arrivalPrice: nullable('number'), arrivalCostBps: nullable('number'),
      quotedQuantity: num, avgMid: nullable('number'), midCostBps: nullable('number'),
      vwapQuantity: num, avgVwap: nullable('number'), vwapCostBps: nullable('number'),
      quoteSource: { type: ['string', 'null'], description: '`synthetic`: the quotes are made up from the bars' },
    }),
    description: 'Costs are in basis points and exclude fees; positive is worse for the order, null means nothing to measure against. '
      + 'VWAP is estimated as (high + low + close) / 3 of the bar each fill traded on.',
  },
  Instrument: object({
    symbol: text, name: text, assetClass: { enum: ASSET_CLASSES }, currency: text, exchange: nullable('string'), multiplier: num,
    priceSymbol: text, underlying: nullable('string'), optionRight: { enum: ['CALL', 'PUT', null] }, strike: nullable('number'),
    expiresOn: { type: ['string', 'null'], format: 'date' }, impliedVol: nullable('number'), marginRate: nullable('number'),
    status: { enum: ['ACTIVE', 'EXPIRED'] }, listedOn: { type: 'string', format: 'date' },
  }),
  TradingHalt: object({
    id: text, reason: text, haltedBy: text, haltedAt: time, cancelledOrders: { type: 'integer' },
    resumedBy: nullable('string'), resumedAt: { type: ['string', 'null'], format: 'date-time' },
  }),
  Restriction: object({ symbol: text, reason: text, restrictedBy: text, restrictedAt: time }),
  OrderPreview: object({
    decision: { enum: ['ACCEPT', 'REJECT'] }, reasons: { type: 'array', items: text }, warnings: { type: 'array', items: text },
    estimate: {
      type: ['object', 'null'],
      description: 'In dollars, at the worst price the order should see; null when there is no price to work from',
      properties: {
        marketPrice: num, price: num, marketable: { type: 'boolean', description: 'The price would let it trade now' },
        value: num, spreadAndImpact: num, commission: num, regulatoryFees: num, buyingPower: num, buyingPowerHeld: num,
        positionBefore: num, positionAfter: { ...num, description: 'Once this and the account\'s other orders the same way have filled' },
        concentrationAfter: nullable('number'),
      },
    },
    marketOpen: nullable('boolean'), nextOpen: { type: ['string', 'null'], format: 'date-time' },
  }),
  Account: object({ id: text, name: text, settlementDays: { enum: [0, 1] } }),
  Break: object({
    id: text, breakType: text, reportedBy: text, executionId: text, diagnosis: { type: 'object' },
    status: { enum: ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RESOLVED'] },
    decision: { type: 'object' }, reportedAt: time,
  }),
}

const query = (name, schema, description) => ({ name, in: 'query', schema, ...(description ? { description } : {}) })
const range = [query('start', text, 'First date, inclusive'), query('end', text, 'Last date, inclusive')]
const orderResult = object({ order: ref('Order'), risk: object({ decision: text, reasons: { type: 'array', items: text } }) })
const instrumentResult = object({ instrument: ref('Instrument'), quote: { type: 'object' }, tradable: { type: 'boolean' }, notTradable: nullable('string') })
const { properties: orderFilters } = jsonSchema(requests.listOrdersQuery)

/**
 * [method, path, tag, summary, options]. Options: `body` (zod), `query`, `ok` (JSON Schema of the
 * success body), `status` (success status, 200), `type` (success media type), `errors` (statuses
 * besides 401, 403 and 500, which every protected route shares), `open` (needs no key).
 */
export const OPERATIONS = [
  ['get', '/api/health', 'Platform', 'Liveness: the process answers', { open: true }],
  ['get', '/api/ready', 'Platform', 'Readiness: the stores answer and the process is not draining', { open: true, errors: [503] }],
  ['get', '/metrics', 'Platform', 'Prometheus metrics', { open: true, type: 'text/plain' }],
  ['get', '/api/openapi.json', 'Platform', 'This document', { open: true }],
  ['get', '/api/metrics/summary', 'Platform', 'Metrics rolled up for the System Health page'],

  ['get', '/api/data/symbols', 'Market data', 'Symbols with stored bars'],
  ['post', '/api/data/fetch', 'Market data', 'Fetch bars from Yahoo Finance and store them', { body: requests.fetchBarsBody, errors: [400, 502] }],
  ['get', '/api/data/bars/{symbol}', 'Market data', 'Stored bars for a symbol', {
    query: Object.entries(jsonSchema(requests.barsQuery).properties).map(([name, schema]) => query(name, schema)), errors: [400],
  }],
  ['get', '/api/data/quality', 'Market data', 'Gaps, spikes, impossible prices and stale series in the daily bars', {
    query: [query('symbol', text, 'Defaults to every stored symbol')], errors: [400],
  }],
  ['get', '/api/analytics/signals', 'Market data', 'Current technical signals', {
    query: [query('symbols', text, 'Comma-separated; defaults to the stored symbols'), query('lookback', { type: 'integer' }), query('trendLength', { type: 'integer' })],
  }],
  ['get', '/api/analytics/indicators/{symbol}', 'Market data', 'Indicator series aligned to the bars', { query: range }],

  ['post', '/api/orders', 'Orders', 'Submit an order; it is risk-checked, filled and settled without further calls', {
    body: requests.createOrderBody, status: 201, ok: orderResult, errors: [400, 409, 422, 429, 503],
    query: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 200 }, description: 'Resending the same key and body returns the first response. Defaults to the account and clientOrderId.' }],
  }],
  ['get', '/api/orders', 'Orders', 'List orders, newest first', {
    query: Object.entries(orderFilters).map(([name, schema]) => query(name, schema)),
    ok: object({ orders: list('Order'), total: num, limit: num, offset: num }), errors: [400, 503],
  }],
  ['post', '/api/orders/preview', 'Orders', 'What an order would cost and whether it would be accepted, without placing it', {
    body: requests.previewOrderBody, ok: ref('OrderPreview'), errors: [400, 422, 503],
  }],
  ['get', '/api/orders/export.csv', 'Orders', 'Every order the filters match, as CSV; refused above 50,000', {
    query: Object.entries(jsonSchema(requests.exportOrdersQuery).properties).map(([name, schema]) => query(name, schema)),
    type: 'text/csv', errors: [400, 422, 503],
  }],
  ['get', '/api/orders/{id}', 'Orders', 'One order', { ok: object({ order: ref('Order') }), errors: [400, 404, 503] }],
  ['patch', '/api/orders/{id}', 'Orders', 'Amend an open order\'s quantity, limit price or both', { body: requests.amendOrderBody, ok: orderResult, errors: [400, 404, 409, 422, 503] }],
  ['post', '/api/orders/{id}/cancel', 'Orders', 'Cancel what is left of an open order', { body: requests.cancelOrderBody, ok: object({ order: ref('Order') }), errors: [400, 404, 409, 503] }],
  ['get', '/api/orders/{id}/events', 'Orders', 'Every state change of an order', { ok: object({ events: list('OrderEvent') }), errors: [400, 404, 503] }],
  ['get', '/api/orders/{id}/cost', 'Orders', 'What an order cost to trade, against its arrival price, the midpoint at each fill and VWAP', {
    ok: object({
      cost: { anyOf: [ref('OrderCost'), { type: 'null' }] },
      pending: { type: 'boolean', description: 'Some fills are not in the report yet' },
    }),
    errors: [400, 404, 503],
  }],
  ['get', '/api/trading', 'Orders', 'Whether trading is stopped, and whether the US stock market is open', {
    ok: object({ halt: { anyOf: [ref('TradingHalt'), { type: 'null' }] }, marketOpen: { type: 'boolean' }, nextOpen: { type: ['string', 'null'], format: 'date-time' } }),
    errors: [503],
  }],
  ['post', '/api/trading/halt', 'Orders', 'Kill switch: cancel every open order and refuse new ones', { body: requests.haltTradingBody, ok: object({ halt: ref('TradingHalt') }), errors: [400, 503] }],
  ['post', '/api/trading/resume', 'Orders', 'Accept orders again', { ok: object({ halt: ref('TradingHalt') }), errors: [409, 503] }],
  ['get', '/api/trading/restrictions', 'Orders', 'The restricted list: symbols in which orders may only reduce a position', { ok: object({ restrictions: list('Restriction') }), errors: [503] }],
  ['post', '/api/trading/restrictions', 'Orders', 'Restrict a symbol, and contracts written on it. Orders already open stay open', { body: requests.restrictSymbolBody, status: 201, ok: object({ restriction: ref('Restriction') }), errors: [400, 409, 503] }],
  ['delete', '/api/trading/restrictions/{symbol}', 'Orders', 'Lift a restriction', { ok: object({ lifted: text }), errors: [400, 404, 503] }],
  ['get', '/api/instruments', 'Instruments', 'Everything that can be traded or priced', {
    query: Object.entries(jsonSchema(requests.listInstrumentsQuery).properties).map(([name, schema]) => query(name, schema)),
    ok: object({ instruments: list('Instrument') }), errors: [400, 503],
  }],
  ['post', '/api/instruments', 'Instruments', 'Add an option, future, forward or CFD', { body: requests.createInstrumentBody, status: 201, ok: instrumentResult, errors: [400, 409, 422, 503] }],
  ['get', '/api/instruments/{symbol}', 'Instruments', 'One instrument with its price, and an option\'s Greeks', { ok: instrumentResult, errors: [404, 503] }],

  ['get', '/api/accounts', 'Accounts', 'Every account', { ok: object({ accounts: list('Account') }), errors: [503] }],
  ['get', '/api/accounts/{id}', 'Accounts', 'Value, buying power, positions and P&L, in total and today', { errors: [404, 503] }],
  ['patch', '/api/accounts/{id}', 'Accounts', 'Choose same-day or T+1 settlement for trades from now on', { body: requests.accountSettingsBody, ok: object({ account: ref('Account') }), errors: [400, 404, 503] }],
  ['get', '/api/accounts/{id}/performance', 'Accounts', 'Time-weighted and money-weighted returns, against a benchmark', {
    query: [query('from', { type: 'string', format: 'date' }, 'Defaults to when the account opened'), query('benchmark', text)], errors: [400, 404, 503],
  }],
  ['get', '/api/accounts/{id}/transfers', 'Accounts', 'Deposits and withdrawals, newest first', { errors: [404, 503] }],
  ['post', '/api/accounts/{id}/transfers', 'Accounts', 'Deposit or withdraw paper cash', { body: requests.transferBody, status: 201, errors: [400, 404, 409, 422, 503] }],
  ['get', '/api/accounts/{id}/lots', 'Accounts', 'Open tax lots', { query: [query('symbol', text)], errors: [400, 404, 503] }],
  ['get', '/api/accounts/{id}/gains', 'Accounts', 'Capital gains and wash sales of a year', { query: [query('year', { type: 'integer' }, 'Defaults to this year')], errors: [400, 404, 503] }],
  ['get', '/api/accounts/{id}/corporate-actions', 'Accounts', 'Splits and dividends received', { errors: [404, 503] }],
  ['get', '/api/accounts/{id}/reconciliations', 'Accounts', 'Daily checks of the books, newest first', { errors: [404, 503] }],

  ['get', '/api/events/stream', 'Orders', 'Order, fill, settlement and break events as they happen (Server-Sent Events)', { type: 'text/event-stream', errors: [503] }],

  ['post', '/api/settlement/run', 'Settlement', 'Run the batch settlement procedure over fills or a replay session', { body: requests.settlementRunBody, errors: [400, 404] }],
  ['get', '/api/settlement/runs', 'Settlement', 'Stored settlement runs'],
  ['get', '/api/settlement/{runId}', 'Settlement', 'One settlement run', { errors: [404] }],
  ['delete', '/api/settlement/{runId}', 'Settlement', 'Delete a settlement run', { errors: [404] }],
  ['get', '/api/settlement/{runId}/ledger', 'Settlement', 'Cash ledger, balances and trial balance of a run', { errors: [404] }],
  ['get', '/api/settlement/{runId}/breaks', 'Settlement', 'Exceptions, fails and reconciliation breaks of a run', { errors: [404] }],
  ['get', '/api/settlement/{runId}/report.pdf', 'Settlement', 'Settlement report', { type: 'application/pdf', errors: [404] }],

  ['get', '/api/ops/breaks', 'Operations', 'Breaks, newest first', { ok: object({ breaks: list('Break') }) }],
  ['post', '/api/ops/breaks', 'Operations', 'Report a break and get a proposed remediation', { body: reportBreakBody, status: 201, ok: ref('Break'), errors: [400, 409, 429, 502, 504] }],
  ['post', '/api/ops/breaks/{id}/decision', 'Operations', 'Approve or reject a proposal; not by whoever reported it', { body: decideBreakBody, ok: ref('Break'), errors: [400, 404, 409] }],
  ['post', '/api/ops/breaks/{id}/retry', 'Operations', 'Settle the failed fill behind an approved break again', { ok: object({ settlement: { enum: ['SETTLED', 'FAILED', 'SKIPPED'] }, break: ref('Break') }), errors: [404, 409, 429] }],

  ['get', '/api/ops/daily-runs', 'Operations', 'Daily closes, newest first'],
  ['post', '/api/ops/daily-runs', 'Operations', 'Run the daily close for the last finished session now', { errors: [409, 429, 503] }],
  ['post', '/api/ops/archive', 'Operations', 'Export order events, executions and journal lines to Parquet, one file per UTC day; days without rows write none', {
    body: requests.archiveBody, errors: [400, 409, 429, 503],
    ok: object({
      from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' },
      files: { type: 'array', items: object({ dataset: text, day: { type: 'string', format: 'date' }, rows: { type: 'integer' }, file: text }) },
    }),
  }],

  ['post', '/api/simulation/start', 'Replay', 'Start a replay session', { body: requests.startSessionBody, errors: [400, 404] }],
  ['get', '/api/simulation/{id}/state', 'Replay', 'Session state', { errors: [404] }],
  ['delete', '/api/simulation/{id}', 'Replay', 'End a session', { errors: [404] }],
  ['post', '/api/simulation/{id}/step', 'Replay', 'Move forward by n bars', { body: requests.stepBody, errors: [400, 404] }],
  ['post', '/api/simulation/{id}/rewind', 'Replay', 'Move back by n bars', { body: requests.stepBody, errors: [400, 404] }],
  ['post', '/api/simulation/{id}/jump', 'Replay', 'Move to a date', { body: requests.jumpBody, errors: [400, 404] }],
  ['post', '/api/simulation/{id}/reset', 'Replay', 'Move back to the start', { errors: [404] }],
  ['put', '/api/simulation/{id}/strategy', 'Replay', 'Change the strategy and replay it', { body: requests.setStrategyBody, errors: [400, 404] }],
  ['get', '/api/simulation/{id}/performance', 'Replay', 'P&L, drawdown and risk-adjusted returns', { errors: [404] }],
  ['get', '/api/simulation/{id}/risk', 'Replay', 'Risk alerts', { errors: [404] }],
  ['get', '/api/simulation/{id}/compliance', 'Replay', 'Detected patterns with an AI-drafted triage', { errors: [404, 502, 504] }],

  ['post', '/api/strategy/generate', 'AI', 'Propose a strategy for a symbol', { body: requests.generateStrategyBody, errors: [400, 429, 502, 504] }],
  ['get', '/api/ai/interactions', 'AI', 'What the model was asked and answered, newest first', {
    query: Object.entries(jsonSchema(requests.aiInteractionsQuery).properties).map(([name, schema]) => query(name, schema)), errors: [400, 503],
  }],
  ['post', '/api/copilot/ask', 'AI', 'Ask about the portfolio, orders or accounts', { body: requests.copilotAskBody, errors: [400, 429, 502, 504] }],
]

const REASONS = {
  400: 'Invalid request', 401: 'Missing API key', 403: 'Wrong API key, or not allowed', 404: 'Not found',
  409: 'Conflicts with the current state', 422: 'Understood but refused, for example by pre-trade risk', 429: 'Too many requests',
  500: 'Internal error', 502: 'An upstream service failed', 503: 'Not available', 504: 'The model did not answer in time',
}

function operation([method, path, tag, summary, options = {}]) {
  const { body, query: params = [], ok = { type: 'object' }, status = 200, type = 'application/json', errors = [], open = false } = options
  const failures = [...errors, ...(open ? [] : [401, 403, 500])].sort()
  const name = path.replace(/^\/api/, '').replace(/[{}]/g, '').split(/[^A-Za-z0-9]+/).filter(Boolean)
  return {
    operationId: [method, ...name.map((part) => part[0].toUpperCase() + part.slice(1))].join(''),
    tags: [tag],
    summary,
    ...(open ? { security: [] } : {}),
    parameters: [
      ...[...path.matchAll(/\{(\w+)\}/g)].map(([, param]) => ({ name: param, in: 'path', required: true, schema: text })),
      ...params,
    ],
    ...(body ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchema(body) } } } } : {}),
    responses: {
      [status]: { description: 'Success', content: { [type]: { schema: type === 'application/json' ? ok : text } } },
      ...Object.fromEntries(
        failures.map((code) => [code, { description: REASONS[code], content: { 'application/json': { schema: ref('Error') } } }]),
      ),
    },
  }
}

export function buildOpenApi() {
  const paths = {}
  for (const op of OPERATIONS) (paths[op[1]] ??= {})[op[0]] = operation(op)
  return {
    openapi: '3.1.0',
    info: {
      title: 'STP trading platform',
      version,
      description: 'Paper trading only: orders, simulated execution, settlement and operations.',
      license: { name: 'ISC', identifier: 'ISC' },
    },
    servers: [{ url: '/' }],
    security: [{ apiKey: [] }, { bearer: [] }],
    paths,
    components: {
      schemas,
      securitySchemes: {
        apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        bearer: { type: 'http', scheme: 'bearer' },
      },
    },
  }
}

export function openApiRouter() {
  const router = Router()
  const document = buildOpenApi()
  router.get('/api/openapi.json', (req, res) => res.json(document))
  return router
}
