import { describe, it, expect } from 'vitest'
import {
  addBusinessDays,
  isBusinessDay,
  nextBusinessDay,
  businessDaysBetween,
  isoDate,
  holidaySet,
  isMarketOpen,
  isStalePrice,
  nextSessionOpen,
} from '../src/posttrade/calendar.js'

describe('settlement calendar', () => {
  it('treats ordinary weekdays as business days', () => {
    expect(isBusinessDay('2025-03-05')).toBe(true) // Wednesday
  })

  it('excludes weekends', () => {
    expect(isBusinessDay('2025-03-08')).toBe(false) // Saturday
    expect(isBusinessDay('2025-03-09')).toBe(false) // Sunday
  })

  it('settles T+1 across a weekend', () => {
    // Friday trade date -> Monday settlement.
    expect(isoDate(addBusinessDays('2025-03-07', 1))).toBe('2025-03-10')
  })

  it('skips a holiday that falls on the settlement day', () => {
    // Independence Day 2025 is Friday the 4th, so Thursday trades settle the following Monday.
    expect(isBusinessDay('2025-07-04')).toBe(false)
    expect(isoDate(addBusinessDays('2025-07-03', 1))).toBe('2025-07-07')
  })

  it('recognizes the fixed and floating exchange holidays', () => {
    const days = holidaySet(2025)
    expect(days.has('2025-01-01')).toBe(true) // New Year's Day
    expect(days.has('2025-01-20')).toBe(true) // MLK Day
    expect(days.has('2025-02-17')).toBe(true) // Washington's Birthday
    expect(days.has('2025-04-18')).toBe(true) // Good Friday
    expect(days.has('2025-05-26')).toBe(true) // Memorial Day
    expect(days.has('2025-06-19')).toBe(true) // Juneteenth
    expect(days.has('2025-09-01')).toBe(true) // Labor Day
    expect(days.has('2025-11-27')).toBe(true) // Thanksgiving
    expect(days.has('2025-12-25')).toBe(true) // Christmas
  })

  it('observes a Saturday holiday on the preceding Friday', () => {
    // 2027-12-25 is a Saturday; the exchange closes Friday the 24th.
    expect(holidaySet(2027).has('2027-12-24')).toBe(true)
  })

  it('observes a Sunday holiday on the following Monday', () => {
    // 2028-01-01 is a Saturday, but 2022-01-01 (Sat) -> Dec 31; use Juneteenth 2027 (Sat).
    expect(holidaySet(2022).has('2022-06-20')).toBe(true) // Juneteenth Sunday -> Monday
  })

  it('rolls forward to the next open day', () => {
    expect(isoDate(nextBusinessDay('2025-03-08'))).toBe('2025-03-10')
    expect(isoDate(nextBusinessDay('2025-03-10'))).toBe('2025-03-10')
  })

  it('counts business days between two dates', () => {
    expect(businessDaysBetween('2025-03-07', '2025-03-10')).toBe(1)
    expect(businessDaysBetween('2025-03-03', '2025-03-07')).toBe(4)
    expect(businessDaysBetween('2025-03-07', '2025-03-07')).toBe(0)
  })

  it('walks backwards for negative offsets', () => {
    expect(isoDate(addBusinessDays('2025-03-10', -1))).toBe('2025-03-07')
  })

  it('rejects an unparseable date', () => {
    expect(() => isoDate('not-a-date')).toThrow(/Invalid date/)
  })
})

describe('market hours', () => {
  const open = (instant, assetClass) => isMarketOpen(new Date(instant), assetClass)

  it('opens shares and options from 09:30 to 16:00 New York time, summer and winter', () => {
    for (const assetClass of ['EQUITY', 'ETF', 'OPTION', 'CFD', undefined]) {
      expect(open('2026-01-05T14:29:59Z', assetClass)).toBe(false)
      expect(open('2026-01-05T14:30:00Z', assetClass)).toBe(true)
      expect(open('2026-01-05T20:59:59Z', assetClass)).toBe(true)
      expect(open('2026-01-05T21:00:00Z', assetClass)).toBe(false)
      expect(open('2026-07-06T13:30:00Z', assetClass)).toBe(true)
      expect(open('2026-07-06T20:00:00Z', assetClass)).toBe(false)
    }
  })

  it('stays shut at weekends and on holidays, and closes at 13:00 on short days', () => {
    expect(open('2026-01-03T16:00:00Z')).toBe(false) // Saturday
    expect(open('2026-12-25T16:00:00Z')).toBe(false)
    expect(open('2026-12-24T17:59:00Z')).toBe(true)
    expect(open('2026-12-24T18:00:00Z')).toBe(false)
  })

  it('trades futures overnight, with an hour\'s break and the weekend off', () => {
    expect(open('2026-01-05T08:00:00Z', 'FUTURE')).toBe(true) // Monday 03:00
    expect(open('2026-01-05T22:30:00Z', 'FUTURE')).toBe(false) // 17:30
    expect(open('2026-01-05T23:00:00Z', 'FUTURE')).toBe(true) // 18:00
    expect(open('2026-01-09T23:30:00Z', 'FUTURE')).toBe(false) // Friday evening
    expect(open('2026-01-11T23:00:00Z', 'FUTURE')).toBe(true) // Sunday 18:00
  })

  it('trades currencies through the week and crypto always', () => {
    for (const assetClass of ['FX', 'FORWARD']) {
      expect(open('2026-01-07T04:00:00Z', assetClass)).toBe(true)
      expect(open('2026-01-09T22:00:00Z', assetClass)).toBe(false) // Friday 17:00
      expect(open('2026-01-10T16:00:00Z', assetClass)).toBe(false)
      expect(open('2026-01-11T22:00:00Z', assetClass)).toBe(true) // Sunday 17:00
    }
    expect(open('2026-01-10T16:00:00Z', 'CRYPTO')).toBe(true)
  })

  it('knows the next open across a weekend', () => {
    expect(nextSessionOpen(new Date('2026-01-10T16:00:00Z')).toISOString()).toBe('2026-01-12T14:30:00.000Z')
  })

  it('forgives a price one session behind, and no more', () => {
    const tuesday = new Date('2026-01-13T15:00:00Z') // the last finished session is Monday the 12th
    expect(isStalePrice(new Date('2026-01-12T00:00:00Z'), tuesday)).toBe(false)
    expect(isStalePrice(new Date('2026-01-09T00:00:00Z'), tuesday)).toBe(false)
    expect(isStalePrice(new Date('2026-01-08T00:00:00Z'), tuesday)).toBe(true)
  })
})
