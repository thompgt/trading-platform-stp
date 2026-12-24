/** Wash sales apply to securities, not to currencies or crypto, which US tax treats as property. */
const WASHABLE = ['EQUITY', 'ETF', 'FUND', 'OPTION']
const WINDOW_DAYS = 30

const day = (date) => Date.parse(date) / 86_400_000
const isoDay = (n) => new Date(n * 86_400_000).toISOString().slice(0, 10)
const round8 = (n) => Math.round(n * 1e8) / 1e8

/** Long-term is held for more than a year, counted to the calendar date. */
function isLongTerm(acquired, sold) {
  const anniversary = new Date(`${acquired}T00:00:00Z`)
  anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 1)
  return Date.parse(sold) > anniversary.getTime()
}

/**
 * Capital gains by sale, with wash sales. Pure.
 *
 * A loss is disallowed as far as the same symbol was bought within 30 days before or after the
 * sale. The disallowed part is added to the cost of the shares bought, which also take over the
 * holding period of the shares sold, so it counts when those are sold in turn.
 *
 * @param {object[]} lots `{ id, symbol, assetClass, openedOn, quantity, orderId }`, oldest first; quantity in
 *   today's shares and negative for a written option
 * @param {object[]} closures `{ lotId, closedOn, quantity, proceedsCents, costCents, feeCents, reason }` in order;
 *   quantity in the shares of the day
 * @param {{ year?: number, splits?: Array<{ symbol: string, exDate: string, ratio: number }> }} [options]
 */
export function capitalGains(lots, closures, { year = null, splits = [] } = {}) {
  const inTodaysShares = (symbol, date, quantity) =>
    round8(splits.reduce((q, s) => (s.symbol === symbol && s.exDate > date ? q * s.ratio : q), quantity))

  const book = new Map(lots.map((lot) => [lot.id, {
    ...lot,
    // What is left of the lot, split where a wash sale has changed the cost of part of it.
    parts: [{ quantity: Math.abs(lot.quantity), extraCents: 0, heldDays: 0, replaces: false }],
  }]))
  const rows = []

  for (const closure of closures) {
    const lot = book.get(closure.lotId)
    const quantity = inTodaysShares(lot.symbol, closure.closedOn, closure.quantity)
    for (const part of take(lot.parts, quantity)) {
      const portion = part.quantity / quantity
      const proceedsCents = Math.round(closure.proceedsCents * portion)
      const basisCents = Math.round((closure.costCents + closure.feeCents) * portion) + part.extraCents
      const gainCents = proceedsCents - basisCents
      const heldSince = isoDay(day(lot.openedOn) - part.heldDays)
      const written = lot.quantity < 0
      let disallowedCents = 0
      if (gainCents < 0 && !written && WASHABLE.includes(lot.assetClass)) {
        const held = day(closure.closedOn) - day(heldSince)
        disallowedCents = wash(book, lot, closure.closedOn, part.quantity, -gainCents, held)
      }
      rows.push({
        symbol: lot.symbol, lotId: lot.id, quantity: round8(closure.quantity * portion), acquiredOn: lot.openedOn, soldOn: closure.closedOn,
        reason: closure.reason, proceedsCents, basisCents, gainCents, disallowedCents, taxableCents: gainCents + disallowedCents,
        term: !written && isLongTerm(heldSince, closure.closedOn) ? 'LONG' : 'SHORT',
      })
    }
  }

  const sales = rows.filter((r) => year == null || r.soldOn.startsWith(String(year)))
  const total = (term, key) => sales.reduce((sum, r) => (term && r.term !== term ? sum : sum + r[key]), 0)
  return {
    sales,
    shortTermCents: total('SHORT', 'taxableCents'),
    longTermCents: total('LONG', 'taxableCents'),
    disallowedCents: total(null, 'disallowedCents'),
    taxableCents: total(null, 'taxableCents'),
  }
}

/** Remove `quantity` from the front of a lot's parts, dividing a part when only some is needed. */
function take(parts, quantity) {
  const taken = []
  let left = quantity
  while (left > 0 && parts.length > 0) {
    const [first] = parts
    if (first.quantity <= left) {
      taken.push(parts.shift())
      left = round8(left - first.quantity)
    } else {
      const extraCents = Math.round((first.extraCents * left) / first.quantity)
      taken.push({ ...first, quantity: left, extraCents })
      first.quantity = round8(first.quantity - left)
      first.extraCents -= extraCents
      left = 0
    }
  }
  return taken
}

/** Move as much of a loss as replacement purchases cover onto their cost; returns the cents moved. */
function wash(book, soldLot, soldOn, quantity, lossCents, heldDays) {
  let left = quantity
  let moved = 0
  for (const lot of book.values()) {
    if (left === 0) break
    if (lot === soldLot || lot.symbol !== soldLot.symbol || lot.quantity < 0) continue
    // Two lots of one order's fills were bought together: neither replaces the other.
    if (lot.orderId != null && lot.orderId === soldLot.orderId) continue
    if (Math.abs(day(lot.openedOn) - day(soldOn)) > WINDOW_DAYS) continue
    const free = lot.parts.filter((p) => !p.replaces)
    for (const part of free) {
      const covered = Math.min(part.quantity, left)
      if (covered === 0) break
      const cents = covered === left ? lossCents - moved : Math.round((lossCents * covered) / quantity)
      const index = lot.parts.indexOf(part)
      const replacement = { quantity: covered, extraCents: cents, heldDays, replaces: true }
      const rest = round8(part.quantity - covered)
      lot.parts.splice(index, 1, replacement, ...(rest > 0 ? [{ ...part, quantity: rest }] : []))
      left = round8(left - covered)
      moved += cents
    }
  }
  return moved
}

/** The report for one account and calendar year. */
export async function gainsReport(pg, accountId, year) {
  const lots = await pg.query(
    `SELECT l.id, l.symbol, i.asset_class, l.opened_on::text AS opened_on, l.quantity, e.order_id
       FROM tax_lots l JOIN instruments i ON i.symbol = l.symbol LEFT JOIN executions e ON e.id = l.execution_id
      WHERE l.account_id = $1 ORDER BY l.opened_on, l.created_at, l.id`,
    [accountId],
  )
  const closures = await pg.query(
    `SELECT c.lot_id, c.closed_on::text AS closed_on, c.quantity, c.proceeds_cents, c.cost_cents, c.fee_cents, c.reason
       FROM lot_closures c JOIN tax_lots l ON l.id = c.lot_id WHERE l.account_id = $1 ORDER BY c.closed_on, c.created_at, c.id`,
    [accountId],
  )
  const splits = await pg.query(
    `SELECT a.symbol, a.ex_date::text AS ex_date, a.numerator / a.denominator AS ratio
       FROM corporate_actions a JOIN corporate_action_applications p ON p.action_id = a.id
      WHERE p.account_id = $1 AND a.action_type = 'SPLIT'`,
    [accountId],
  )
  // Futures, forwards and CFDs have no lots: their gains are whatever was paid in cash each day.
  const contracts = await pg.one(
    `SELECT COALESCE(sum(l.credit_cents - l.debit_cents), 0)::bigint AS cents
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE l.account_id = $1 AND l.ledger_code = '4100' AND extract(year FROM e.posted_at AT TIME ZONE 'America/New_York') = $2`,
    [accountId, year],
  )
  const report = capitalGains(
    lots.map((l) => ({
      id: l.id, symbol: l.symbol, assetClass: l.asset_class, openedOn: l.opened_on, quantity: Number(l.quantity), orderId: l.order_id,
    })),
    closures.map((c) => ({
      lotId: c.lot_id, closedOn: c.closed_on, quantity: Number(c.quantity), proceedsCents: Number(c.proceeds_cents),
      costCents: Number(c.cost_cents), feeCents: Number(c.fee_cents), reason: c.reason,
    })),
    { year, splits: splits.map((s) => ({ symbol: s.symbol, exDate: s.ex_date, ratio: Number(s.ratio) })) },
  )
  const dollars = (cents) => cents / 100
  return {
    year,
    sales: report.sales.map(({ proceedsCents, basisCents, gainCents, disallowedCents, taxableCents, ...sale }) => ({
      ...sale, proceeds: dollars(proceedsCents), basis: dollars(basisCents), gain: dollars(gainCents),
      washSaleDisallowed: dollars(disallowedCents), taxable: dollars(taxableCents),
    })),
    shortTerm: dollars(report.shortTermCents),
    longTerm: dollars(report.longTermCents),
    washSaleDisallowed: dollars(report.disallowedCents),
    taxable: dollars(report.taxableCents),
    contracts: dollars(Number(contracts.cents)),
  }
}
