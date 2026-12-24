import { businessDaysBetween, isBusinessDay, isoDate, addBusinessDays } from '../posttrade/calendar.js'

/** A one-day move past this is worth a look. Real ones exist, so it is a warning. */
const SPIKE = 0.25
/** Business days without a new daily bar before a series counts as out of date. */
const STALE_DAYS = 3

/** Yahoo marks non-US listings with a suffix (7203.T), and crypto and FX trade at weekends. */
const followsUsCalendar = (symbol) => !/[.=]|-[A-Z]{3}$/.test(symbol)

/**
 * Check one symbol's daily bars, oldest first. Pure and deterministic.
 *
 * @returns {Array<{ check: 'BAD_PRICE'|'SPIKE'|'GAP'|'STALE', severity: 'high'|'medium'|'low', date: string, message: string }>}
 */
export function checkBars(symbol, bars, { now = new Date() } = {}) {
  const issues = []
  const add = (check, severity, date, message) => issues.push({ symbol, check, severity, date, message })
  const usCalendar = followsUsCalendar(symbol)

  bars.forEach((bar, i) => {
    const date = isoDate(bar.ts)
    const { open, high, low, close } = bar
    if (![open, high, low, close].every((p) => p > 0)) {
      add('BAD_PRICE', 'high', date, 'A price is zero, negative or missing')
    } else if (high < Math.max(open, close, low) || low > Math.min(open, close)) {
      add('BAD_PRICE', 'high', date, 'The open or close lies outside the high-low range')
    }

    const previous = bars[i - 1]
    if (!previous) return
    const move = close / previous.close - 1
    if (Math.abs(move) > SPIKE) {
      const next = bars[i + 1]
      // A jump that undoes itself the next day is a bad print far more often than news.
      const reverted = next && Math.abs(next.close / previous.close - 1) < SPIKE / 5
      add('SPIKE', reverted ? 'high' : 'medium', date,
        `Close moved ${(move * 100).toFixed(1)}% in one day${reverted ? ' and came straight back' : ''}`)
    }
    if (usCalendar) {
      const missing = businessDaysBetween(previous.ts, bar.ts) - (isBusinessDay(bar.ts) ? 1 : 0)
      if (missing > 0) {
        add('GAP', missing > 1 ? 'high' : 'medium', isoDate(addBusinessDays(previous.ts, 1)),
          `${missing} trading day${missing === 1 ? '' : 's'} missing before ${date}`)
      }
    }
  })

  const last = bars.at(-1)
  if (last && usCalendar) {
    const age = businessDaysBetween(last.ts, now)
    if (age > STALE_DAYS) add('STALE', 'medium', isoDate(last.ts), `No new bar for ${age} trading days`)
  }
  return issues
}
