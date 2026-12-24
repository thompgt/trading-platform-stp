/**
 * Portfolio returns from a daily series of value and cumulative net deposits. Pure.
 *
 * Money added or taken out counts from the start of its day, so a deposit is never a gain.
 */

const DAYS_PER_YEAR = 365
const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000

/** Points are closes, so the start of a day is the close before it, but never before the last point. */
function startOfDay(date, previousDate) {
  const dayBefore = new Date(Date.parse(date) - 86_400_000).toISOString().slice(0, 10)
  return dayBefore > previousDate ? dayBefore : previousDate
}

/**
 * @param {Array<{ date: string, equityCents: number, netDepositsCents: number }>} series oldest first
 * @param {{ date: string, equityCents: number, netDepositsCents: number }} start where the period begins;
 *   an account with nothing in it, to measure from its opening
 */
export function computeReturns(series, start) {
  let growth = 1
  let previous = start
  const flows = start.equityCents > 0 ? [{ date: start.date, cents: start.equityCents }] : []
  const points = [{ date: start.date, equityCents: start.equityCents, netDepositsCents: start.netDepositsCents, growth: 1 }]
  for (const day of series) {
    const flow = day.netDepositsCents - previous.netDepositsCents
    if (flow !== 0) flows.push({ date: startOfDay(day.date, previous.date), cents: flow })
    const base = previous.equityCents + flow
    if (base > 0) growth *= day.equityCents / base
    points.push({ date: day.date, equityCents: day.equityCents, netDepositsCents: day.netDepositsCents, growth })
    previous = day
  }
  const days = daysBetween(start.date, previous.date)
  const moneyGrowth = moneyWeightedGrowth(flows, previous)
  return { days, points, timeWeighted: summary(growth, days), moneyWeighted: summary(moneyGrowth, days) }
}

/** A return for the period, and per year once there is a year to go on: less would only exaggerate. */
function summary(growth, days) {
  if (growth == null) return { pct: null, annualisedPct: null }
  return {
    pct: (growth - 1) * 100,
    annualisedPct: days >= DAYS_PER_YEAR ? (growth ** (DAYS_PER_YEAR / days) - 1) * 100 : null,
  }
}

/**
 * The internal rate of return, as growth over the whole period: the one steady rate at which the
 * deposits would have grown to the final value. Null when no rate does.
 */
function moneyWeightedGrowth(flows, end) {
  if (flows.length === 0) return null
  const total = daysBetween(flows[0].date, end.date)
  const invested = flows.reduce((sum, f) => sum + f.cents, 0)
  if (total === 0) return invested > 0 ? end.equityCents / invested : null
  const surplus = (growth) =>
    flows.reduce((sum, f) => sum + f.cents * growth ** (daysBetween(f.date, end.date) / total), 0) - end.equityCents

  let low = 1e-9
  let high = 2
  while (surplus(high) < 0) {
    high *= 2
    if (high > 1e9) return null
  }
  if (surplus(low) > 0) return null
  for (let i = 0; i < 100; i++) {
    const middle = (low + high) / 2
    if (surplus(middle) < 0) low = middle
    else high = middle
  }
  return (low + high) / 2
}

/**
 * Growth of a benchmark on each of the given dates, 1 on the first. Each date takes the last
 * close on or before it; the first takes the close before it, because the portfolio's own
 * first day counts. Null where there is no price.
 *
 * @param {Array<{ ts: Date|string, close: number }>} bars oldest first, dividends reinvested
 * @param {string[]} dates ascending
 * @param {{ includeFirstDay?: boolean }} [options]
 */
export function benchmarkGrowth(bars, dates, { includeFirstDay = true } = {}) {
  const days = bars.map((b) => ({ date: new Date(b.ts).toISOString().slice(0, 10), close: b.close }))
  const closeAt = (date, before = false) => days.findLast((d) => (before ? d.date < date : d.date <= date))?.close ?? null
  const base = closeAt(dates[0], includeFirstDay)
  return dates.map((date, i) => {
    if (i === 0) return base == null ? null : 1
    const close = closeAt(date)
    return base == null || close == null ? null : close / base
  })
}
