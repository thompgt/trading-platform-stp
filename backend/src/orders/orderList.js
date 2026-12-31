/** The most orders one file may hold. */
export const MAX_EXPORT_ROWS = 50_000

const CONDITIONS = {
  accountId: (p) => `account_id = ${p}`,
  symbol: (p) => `symbol = ${p}`,
  side: (p) => `side = ${p}`,
  status: (p) => `status = ${p}`,
  // Whole New York days, both included, so an evening order counts on the day it was sent there.
  from: (p) => `created_at >= ${p}::date::timestamp AT TIME ZONE 'America/New_York'`,
  to: (p) => `created_at < (${p}::date + 1)::timestamp AT TIME ZONE 'America/New_York'`,
}

/** The WHERE clause and parameters for the filters that are set. */
export function orderFilter(filters) {
  const set = Object.entries(CONDITIONS).filter(([name]) => filters[name] !== undefined)
  return {
    where: set.length > 0 ? `WHERE ${set.map(([, condition], i) => condition(`$${i + 1}`)).join(' AND ')}` : '',
    params: set.map(([name]) => filters[name]),
  }
}

const CSV_COLUMNS = [
  'createdAt', 'id', 'clientOrderId', 'accountId', 'symbol', 'side', 'orderType', 'timeInForce', 'quantity', 'limitPrice',
  'status', 'filledQuantity', 'avgFillPrice', 'arrivalPrice', 'expiresAt', 'updatedAt',
]

/**
 * One value as a CSV field. Text a caller chose, such as an order's own reference, is kept from
 * running as a formula when the file is opened in a spreadsheet.
 */
function csvField(value) {
  if (value == null) return ''
  if (typeof value === 'number') return String(value)
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function ordersCsv(orders) {
  return [CSV_COLUMNS, ...orders.map((order) => CSV_COLUMNS.map((column) => order[column]))]
    .map((row) => `${row.map(csvField).join(',')}\r\n`)
    .join('')
}
