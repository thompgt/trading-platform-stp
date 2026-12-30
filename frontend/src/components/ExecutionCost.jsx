import { useCallback, useEffect } from 'react'
import { Card, Badge } from './ui.jsx'
import { getOrderCost } from '../api/backend.js'
import { number } from '../lib/format.js'
import { useLoad } from '../lib/useLoad.js'

/** How soon to look again for fills that have not reached the cost report. */
const RETRY_MS = 2000

const dollars = (value) => (value == null ? '—' : `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`)
const bps = (value) => (value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)} bps`)

/** What an order cost to trade. Loads again whenever more of the order has filled. */
export default function ExecutionCost({ orderId, filledQuantity }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- filledQuantity is what makes the answer change
  const load = useCallback(() => getOrderCost(orderId), [orderId, filledQuantity])
  const { loading, data, error, reload } = useLoad(load)

  useEffect(() => {
    if (!data?.pending || error) return undefined
    const timer = setTimeout(reload, RETRY_MS)
    return () => clearTimeout(timer)
  }, [data, error, reload])

  const cost = data?.cost
  const rows = cost && [
    ['Arrival price', 'the midpoint when the order was accepted', cost.arrivalPrice, cost.arrivalCostBps, cost.arrivalPrice == null ? 0 : cost.quantity],
    ['Midpoint at each fill', 'halfway between the bid and ask', cost.avgMid, cost.midCostBps, cost.quotedQuantity],
    ['VWAP', 'estimated from the high, low and close of the bar each fill traded on', cost.avgVwap, cost.vwapCostBps, cost.vwapQuantity],
  ]

  return (
    <Card title="Execution cost" subtitle="How far the average price was from three benchmarks, before fees. Positive is worse for you.">
      {loading && <p className="empty-state">Loading costs…</p>}
      {error && <p className="error-banner">Could not load costs: {error}</p>}
      {data?.pending && !error && <p className="form-note">Some fills are still on their way to this report.</p>}
      {rows && (
        <>
          <p>
            {number(cost.quantity)} {cost.symbol} {cost.side === 'BUY' ? 'bought' : 'sold'} at an average of {dollars(cost.avgPrice)}{' '}
            {cost.quoteSource === 'synthetic' && <Badge status="warning">Synthetic quotes</Badge>}
          </p>
          <table className="data-table">
            <thead>
              <tr>
                <th>Compared with</th>
                <th>Benchmark</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([name, meaning, benchmark, value, covered]) => (
                <tr key={name}>
                  <td>
                    {name} <span className="form-note">{meaning}</span>
                    {covered > 0 && covered < cost.quantity && <span className="form-note"> (covers {number(covered)} of {number(cost.quantity)})</span>}
                  </td>
                  <td>{dollars(benchmark)}</td>
                  <td>{bps(value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Card>
  )
}
