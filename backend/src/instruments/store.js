import { httpError } from '../middleware/errors.js'
import { toMicros } from '../orders/orderShape.js'
import { INSTRUMENT_COLUMNS, isDerivative, occSymbol, toInstrument } from './instrument.js'
import { findInstruments } from './quotes.js'

/** Register a symbol the data provider knows, or refresh its details. Contract terms are never touched. */
export async function registerInstrument(pg, { symbol, name, assetClass, currency, exchange }) {
  await pg.query(
    `INSERT INTO instruments (symbol, name, asset_class, currency, exchange, price_symbol) VALUES ($1, $2, $3, $4, $5, $1)
     ON CONFLICT (symbol) DO UPDATE
       SET name = EXCLUDED.name, asset_class = EXCLUDED.asset_class, currency = EXCLUDED.currency, exchange = EXCLUDED.exchange
     WHERE instruments.price_symbol = instruments.symbol AND instruments.underlying IS NULL AND instruments.margin_rate IS NULL`,
    [symbol, name, assetClass, currency, exchange],
  )
}

export async function listInstruments(pg, { assetClass, underlying } = {}) {
  const rows = await pg.query(
    `SELECT ${INSTRUMENT_COLUMNS} FROM instruments
      WHERE ($1::text IS NULL OR asset_class = $1) AND ($2::text IS NULL OR underlying = $2)
      ORDER BY asset_class, underlying, expires_on, option_right, strike_micros, symbol LIMIT 1000`,
    [assetClass ?? null, underlying ?? null],
  )
  return rows.map(toInstrument)
}

const compactDate = (date) => date.slice(2).replaceAll('-', '')

/** Add an option, future, forward or CFD. Its symbol follows from its terms unless one is given. */
export async function createDerivative(pg, terms) {
  const { assetClass, underlying = null, priceSymbol = null, expiresOn = null, optionRight = null, strike = null } = terms
  const sourceSymbol = priceSymbol ?? underlying
  const source = (await findInstruments(pg, [sourceSymbol])).get(sourceSymbol)
  if (!source) {
    throw httpError(422, `Unknown symbol ${sourceSymbol}: fetch its market data first`, { kind: 'unknown_symbol' })
  }
  if (isDerivative(source) && source.assetClass !== 'FUTURE') {
    throw httpError(422, `A contract cannot be written on ${sourceSymbol}, which is itself a derivative`, { kind: 'invalid_underlying' })
  }
  const symbol =
    terms.symbol ??
    { OPTION: () => occSymbol(terms), FORWARD: () => `${underlying}-FWD-${compactDate(expiresOn)}`, CFD: () => `${underlying}-CFD` }[assetClass]()
  const names = {
    OPTION: `${underlying} ${expiresOn} ${strike} ${optionRight === 'CALL' ? 'call' : 'put'}`,
    FUTURE: `${source.name} future${expiresOn ? ` ${expiresOn}` : ''}`,
    FORWARD: `${underlying} forward ${expiresOn}`,
    CFD: `${underlying} contract for difference`,
  }
  const [row] = await pg.query(
    `INSERT INTO instruments (symbol, name, asset_class, currency, exchange, multiplier, price_symbol, underlying, option_right,
                              strike_micros, expires_on, implied_vol, margin_rate)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (symbol) DO NOTHING RETURNING ${INSTRUMENT_COLUMNS}`,
    [
      symbol, terms.name ?? names[assetClass], assetClass, source.currency, source.exchange, terms.multiplier,
      source.priceSymbol, underlying, optionRight, toMicros(strike), expiresOn, terms.impliedVol ?? null, terms.marginRate ?? null,
    ],
  )
  if (!row) throw httpError(409, `${symbol} already exists`, { kind: 'duplicate_instrument' })
  return toInstrument(row)
}
