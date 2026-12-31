/**
 * Request body schemas, kept together so the API's accepted shapes can be read in one place.
 *
 * Messages are written to be shown to a caller as-is, and deliberately match the wording the
 * hand-rolled checks used, so the API's error text does not change under anyone.
 */
import { z } from 'zod'
import { STRATEGY_KINDS } from '../simulation/strategyRunner.js'
import { BAR_SIZES } from '../data/marketData.js'
import { ASSET_CLASSES } from '../instruments/instrument.js'
import { isBusinessDay, marketDate } from '../posttrade/calendar.js'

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
const orderBody = (extra) => z
  .object({
    ...extra,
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

export const createOrderBody = orderBody({
  clientOrderId: z.string().trim().min(1, 'clientOrderId is required').max(100),
  // Send it even though an identical order was sent moments ago.
  allowDuplicate: z.boolean().optional(),
})

export const previewOrderBody = orderBody({})

export const amendOrderBody = z
  .object({
    quantity: orderQuantity.optional(),
    limitPrice: limitPrice.optional(),
    version: z.number().int().positive().optional(),
  })
  .refine((data) => data.quantity != null || data.limitPrice != null, { message: 'quantity or limitPrice is required' })

export const cancelOrderBody = z.object({ reason: z.string().trim().min(1).max(500).optional() })

export const restrictSymbolBody = z.object({
  symbol: symbol.transform((s) => s.toUpperCase()),
  reason: z.string().trim().min(1, 'reason is required').max(500),
})
export const restrictedSymbolParam = symbol.transform((s) => s.toUpperCase())

export const haltTradingBody = z.object({ reason: z.string().trim().min(1, 'reason is required').max(500) })

/** Trading dates in New York, both included. */
const orderFilters = {
  accountId: z.string().trim().min(1).max(50).optional(),
  symbol: symbol.transform((s) => s.toUpperCase()).optional(),
  side: z.enum(['BUY', 'SELL'], { message: 'side must be BUY or SELL' }).optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  from: z.iso.date('from must be a date, YYYY-MM-DD').optional(),
  to: z.iso.date('to must be a date, YYYY-MM-DD').optional(),
}

export const exportOrdersQuery = z.object(orderFilters)

export const listOrdersQuery = z.object({
  ...orderFilters,
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})

// --- /api/accounts --------------------------------------------------------------------

const upperSymbol = symbol.transform((s) => s.toUpperCase())
const calendarDate = z.iso.date('must be a date, YYYY-MM-DD')

export const accountSettingsBody = z.object({
  settlementDays: z.union([z.literal(0), z.literal(1)], { message: 'settlementDays must be 0 (same day) or 1 (T+1)' }),
})

export const transferBody = z.object({
  direction: z.enum(['DEPOSIT', 'WITHDRAWAL'], { message: 'direction must be DEPOSIT or WITHDRAWAL' }),
  amount: z
    .number({ message: 'amount must be a number' })
    .positive('amount must be positive')
    .max(1e12, 'amount is implausibly large')
    .refine((a) => Math.abs(a * 100 - Math.round(a * 100)) < 1e-4, { message: 'amount has more than two decimal places' }),
  // The caller's own id for the transfer: sending it again does not move the money twice.
  reference: z.string().trim().min(1, 'reference is required').max(100),
})

export const performanceQuery = z.object({ from: calendarDate.optional(), benchmark: upperSymbol.optional() })
export const lotsQuery = z.object({ symbol: upperSymbol.optional() })
export const gainsQuery = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() })

// --- /api/instruments -----------------------------------------------------------------

const expiry = calendarDate
  .refine((d) => isBusinessDay(d), { message: 'expiresOn must be a trading day' })
  .refine((d) => d >= marketDate(), { message: 'expiresOn is in the past' })
const multiplier = z.number().positive('multiplier must be positive').max(1_000_000)
const marginRate = z.number().positive('marginRate must be positive').max(1, 'marginRate is a share of the notional, at most 1')
const contractName = z.string().trim().min(1).max(200).optional()

/** A contract to add. Shares, funds, indices, currencies and crypto come with their market data. */
export const createInstrumentBody = z.discriminatedUnion(
  'assetClass',
  [
    z.object({
      assetClass: z.literal('OPTION'), underlying: upperSymbol, expiresOn: expiry, name: contractName,
      optionRight: z.enum(['CALL', 'PUT'], { message: 'optionRight must be CALL or PUT' }),
      strike: z.number().positive('strike must be positive').max(99_999)
        .refine((s) => Math.abs(s * 1000 - Math.round(s * 1000)) < 1e-6, { message: 'strike has more than three decimal places' }),
      multiplier: multiplier.default(100),
      // Annualised, 0.25 for 25%. Measured from the underlying's own prices when left out.
      impliedVol: z.number().positive().max(10).optional(),
    }),
    z.object({
      assetClass: z.literal('FUTURE'), name: contractName, expiresOn: expiry, multiplier, marginRate: marginRate.default(0.1),
      symbol: upperSymbol.refine((s) => /^[A-Z0-9.-]+$/.test(s), { message: 'symbol may hold letters, digits, dots and dashes' }),
      // Whose bars price it, such as ES=F.
      priceSymbol: upperSymbol,
    }),
    z.object({
      assetClass: z.literal('FORWARD'), underlying: upperSymbol, expiresOn: expiry, name: contractName,
      multiplier: multiplier.default(1), marginRate: marginRate.default(0.2),
    }),
    z.object({
      assetClass: z.literal('CFD'), underlying: upperSymbol, name: contractName,
      multiplier: multiplier.default(1), marginRate: marginRate.default(0.2),
    }),
  ],
  { message: 'assetClass must be OPTION, FUTURE, FORWARD or CFD' },
)

export const listInstrumentsQuery = z.object({ assetClass: z.enum(ASSET_CLASSES).optional(), underlying: upperSymbol.optional() })

// --- /api/ops/archive -----------------------------------------------------------------

/** Longest range one archive request may cover, so it finishes while the caller waits. */
export const MAX_ARCHIVE_DAYS = 31

/** UTC days, both included. Strict: a caller cannot choose where the files go. */
export const archiveBody = z
  .strictObject({ from: calendarDate, to: calendarDate })
  .refine(({ from, to }) => from <= to, { message: 'from is after to', path: ['from'] })
  .refine(({ from, to }) => (Date.parse(to) - Date.parse(from)) / 86_400_000 < MAX_ARCHIVE_DAYS, {
    message: `the range may cover at most ${MAX_ARCHIVE_DAYS} days`, path: ['to'],
  })

// --- /api/ai --------------------------------------------------------------------------

export const aiInteractionsQuery = z.object({
  agent: z.string().trim().min(1).max(50).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
})

export const orderIdParam = z.object({
  id: z.string().uuid('order id must be a UUID'),
})
