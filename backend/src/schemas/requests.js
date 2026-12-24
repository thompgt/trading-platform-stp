/**
 * Request body schemas, kept together so the API's accepted shapes can be read in one place.
 *
 * Messages are written to be shown to a caller as-is, and deliberately match the wording the
 * hand-rolled checks used, so the API's error text does not change under anyone.
 */
import { z } from 'zod'
import { STRATEGY_KINDS } from '../simulation/strategyRunner.js'
import { BAR_SIZES } from '../data/marketData.js'

/** A non-empty ticker. Upper-casing stays in the handlers, which already do it. */
const symbol = z.string().trim().min(1, 'symbol is required').max(32)

/** `1h` is accepted because Yahoo does, and stored as the `60m` it is. */
const interval = z
  .enum([...BAR_SIZES, '1h'], { message: `interval must be one of ${BAR_SIZES.join(', ')}` })
  .transform((v) => (v === '1h' ? '60m' : v))
  .default('1d')

/** `total_return` reinvests dividends, so a series reflects what a holder earned. */
const adjust = z.enum(['price', 'total_return'], { message: 'adjust must be price or total_return' }).default('price')

/**
 * Cursor movements are counts of bars. A fractional `n` used to flow straight into
 * `bars.slice`, which silently truncates — the replay then sat at a position no caller
 * asked for. Integers only.
 */
const barCount = z
  .number({ message: 'n must be a number' })
  .int('n must be a whole number of bars')
  .min(-100_000)
  .max(100_000)

/** An execution as the settlement procedure expects one. */
const fill = z.object({
  ts: z.union([z.string(), z.date()]),
  side: z.enum(['BUY', 'SELL'], { message: 'side must be BUY or SELL' }),
  qty: z.number().positive('qty must be positive'),
  price: z.number().nonnegative('price cannot be negative'),
})

export const strategyDefinition = z.object({
  kind: z.enum(STRATEGY_KINDS, {
    message: `strategy.kind must be one of ${STRATEGY_KINDS.join(', ')}`,
  }),
  params: z.record(z.string(), z.number()).optional(),
})

// --- /api/data ------------------------------------------------------------------------

export const fetchBarsBody = z.object({
  symbol,
  period1: z.union([z.string().min(1), z.date()], { message: 'period1 is required' }),
  period2: z.union([z.string().min(1), z.date()], { message: 'period2 is required' }),
  interval,
})

export const barsQuery = z.object({
  start: z.string().min(1).optional(),
  end: z.string().min(1).optional(),
  interval,
  adjust,
})

export const qualityQuery = z.object({ symbol: symbol.transform((s) => s.toUpperCase()).optional() })

// --- /api/simulation ------------------------------------------------------------------

export const startSessionBody = z.object({
  symbol,
  start: z.string().min(1).optional(),
  end: z.string().min(1).optional(),
  interval,
  adjust,
  strategy: strategyDefinition.nullish(),
  startingCash: z.number().positive('startingCash must be positive').optional(),
})

export const stepBody = z.object({ n: barCount.optional() })

export const jumpBody = z.object({
  date: z.string({ message: 'date is required' }).min(1, 'date is required'),
})

export const setStrategyBody = z.object({ strategy: strategyDefinition })

// --- /api/settlement ------------------------------------------------------------------

/**
 * `symbol` and `fills` are optional here because either may come from a replay session
 * instead; the handler decides whether enough was supplied, and keeps its own wording. What
 * this schema does enforce is that anything that *is* supplied has the right shape — the
 * route used to accept literally any array as a batch of executions.
 *
 * `runId` is absent on purpose. It is minted server-side, and a schema that silently strips
 * it is the clearest possible statement that a caller cannot choose one.
 */
export const settlementRunBody = z.object({
  sessionId: z.string().min(1).nullish(),
  symbol: symbol.optional(),
  fills: z.array(fill, { message: 'fills must be an array' }).optional(),
  startingCash: z.number().nonnegative('startingCash cannot be negative').optional(),
  valuationDate: z.string().min(1).nullish(),
  confirmDiscrepancies: z.record(z.string(), z.record(z.string(), z.number())).optional(),
  failedTradeIds: z.array(z.string()).optional(),
  custodianDiscrepancies: z.record(z.string(), z.number()).optional(),
})

// --- Gen-AI routes --------------------------------------------------------------------

export const generateStrategyBody = z.object({
  symbol,
  context: z.string().max(4000).optional(),
})

export const copilotAskBody = z.object({
  question: z.string({ message: 'question is required' }).trim().min(1, 'question is required').max(2000),
  // Free-form facts JSON supplied by the caller and passed to the model as grounding; the
  // shape is the caller's business, the size is not.
  facts: z.unknown().optional(),
})

// --- /api/orders ----------------------------------------------------------------------

export const ORDER_STATUSES = [
  'NEW',
  'PENDING_RISK',
  'REJECTED',
  'WORKING',
  'PARTIALLY_FILLED',
  'FILLED',
  'CANCELLED',
  'EXPIRED',
  'ALLOCATED',
  'SETTLED',
]

const orderQuantity = z
  .number({ message: 'quantity must be a number' })
  .int('quantity must be a whole number')
  .positive('quantity must be positive')
  .max(1_000_000_000, 'quantity is implausibly large')

const limitPrice = z
  .number({ message: 'limitPrice must be a number' })
  .positive('limitPrice must be positive')
  .max(1_000_000, 'limitPrice is implausibly large')
  .refine((p) => Math.abs(p * 1e6 - Math.round(p * 1e6)) < 1e-6, {
    message: 'limitPrice has more than six decimal places',
  })

/**
 * A new order. Quantities are whole shares — the settlement maths (`notionalCents`) refuses
 * anything else, so a fractional quantity is rejected here rather than half-way through.
 * Prices are dollars with at most six decimals, the precision the order tables store.
 */
export const createOrderBody = z
  .object({
    clientOrderId: z.string().trim().min(1, 'clientOrderId is required').max(100),
    accountId: z.string().trim().min(1, 'accountId is required').max(50),
    symbol: symbol.transform((s) => s.toUpperCase()),
    side: z.enum(['BUY', 'SELL'], { message: 'side must be BUY or SELL' }),
    orderType: z.enum(['MARKET', 'LIMIT'], { message: 'orderType must be MARKET or LIMIT' }),
    timeInForce: z.enum(['DAY', 'IOC', 'FOK', 'GTC']).default('DAY'),
    quantity: orderQuantity,
    limitPrice: limitPrice.optional(),
    // Tax lots a sale takes first, in this order. Without it, the oldest go first.
    lotIds: z.array(z.string().uuid('lotIds must be UUIDs')).min(1).max(100).optional(),
  })
  .refine((data) => data.orderType !== 'LIMIT' || data.limitPrice != null, {
    message: 'limitPrice is required for LIMIT orders',
    path: ['limitPrice'],
  })
  .refine((data) => data.orderType !== 'MARKET' || data.limitPrice == null, {
    message: 'limitPrice must not be set on a MARKET order',
    path: ['limitPrice'],
  })
  .refine((data) => data.side === 'SELL' || data.lotIds == null, {
    message: 'lotIds only apply to a SELL order',
    path: ['lotIds'],
  })

export const amendOrderBody = z
  .object({
    quantity: orderQuantity.optional(),
    limitPrice: limitPrice.optional(),
    version: z.number().int().positive().optional(),
  })
  .refine((data) => data.quantity != null || data.limitPrice != null, { message: 'quantity or limitPrice is required' })

export const cancelOrderBody = z.object({ reason: z.string().trim().min(1).max(500).optional() })

export const listOrdersQuery = z.object({
  accountId: z.string().trim().min(1).max(50).optional(),
  symbol: symbol.transform((s) => s.toUpperCase()).optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})

export const orderIdParam = z.object({
  id: z.string().uuid('order id must be a UUID'),
})
