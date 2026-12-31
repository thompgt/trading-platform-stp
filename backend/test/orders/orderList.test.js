import { describe, it, expect } from 'vitest'
import { orderFilter, ordersCsv } from '../../src/orders/orderList.js'

describe('orderFilter', () => {
  it('numbers only the filters that are set, and binds every value', () => {
    expect(orderFilter({})).toEqual({ where: '', params: [] })
    const { where, params } = orderFilter({ symbol: 'AAPL', side: undefined, to: '2026-01-05' })
    expect(where).toMatch(/^WHERE symbol = \$1 AND created_at < \(\$2::date \+ 1\)/)
    expect(params).toEqual(['AAPL', '2026-01-05'])
  })
})

describe('ordersCsv', () => {
  const lines = (order) => ordersCsv([order]).split('\r\n')
  it('leaves missing values empty and quotes what needs it', () => {
    const [header, row, end] = lines({ clientOrderId: 'a,"b"', quantity: 10, limitPrice: null })
    expect(header.split(',').slice(0, 3)).toEqual(['createdAt', 'id', 'clientOrderId'])
    expect(row).toBe(',,"a,""b""",,,,,,10,,,,,,,')
    expect(end).toBe('')
  })
  it('stops a reference from running as a spreadsheet formula', () => {
    for (const start of ['=', '+', '-', '@']) expect(lines({ clientOrderId: `${start}1+1` })[1]).toContain(`'${start}1+1`)
    expect(lines({ clientOrderId: '=HYPERLINK("x")' })[1]).toContain(`"'=HYPERLINK(""x"")"`)
  })
})
