import { describe, it, expect } from 'vitest'
import { daysBetween } from '../src/archive/parquet.js'

describe('daysBetween', () => {
  it('lists every UTC day, inclusive, across a month end', () => {
    expect(daysBetween('2026-02-27', '2026-03-01')).toEqual(['2026-02-27', '2026-02-28', '2026-03-01'])
  })
  it('refuses anything that is not a real date, or a reversed range', () => {
    for (const bad of ['2026-02-30', '2026-2-1', "2026-01-01'; DROP TABLE orders"]) {
      expect(() => daysBetween(bad, '2026-03-01')).toThrow(/Not a date/)
    }
    expect(() => daysBetween('2026-03-02', '2026-03-01')).toThrow(/is after/)
  })
})
