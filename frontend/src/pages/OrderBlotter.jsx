import { useCallback, useEffect, useState } from 'react'
import { Card, Badge } from '../components/ui.jsx'
import { get, post, ApiError } from '../api/client.js'
import { openEventStream } from '../api/eventStream.js'

/** The account a fresh install trades on (seeded by backend migration 004). */
export const ACCOUNT_ID = 'PAPER-001'

const STATUS_TONE = {
  NEW: 'warning',
  PENDING_RISK: 'warning',
  WORKING: 'warning',
  PARTIALLY_FILLED: 'warning',
  FILLED: 'healthy',
  ALLOCATED: 'healthy',
  SETTLED: 'healthy',
  REJECTED: 'alert',
  CANCELLED: 'low',
}

const STREAM_LABEL = { connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…' }

/** Newest first; an update replaces the row only if it is not older than what is shown. */
export function mergeOrder(list, incoming) {
  const index = list.findIndex((o) => o.id === incoming.id)
  if (index === -1) return [incoming, ...list]
  if ((incoming.version ?? 0) < (list[index].version ?? 0)) return list
  const next = [...list]
  next[index] = { ...list[index], ...incoming }
  return next
}

const price = (value) => (value == null ? 'MKT' : `$${Number(value).toFixed(2)}`)

export default function OrderBlotter() {
  const [orders, setOrders] = useState([])
  const [loadState, setLoadState] = useState({ loading: true, error: null })
  const [stream, setStream] = useState('connecting')
  const [selected, setSelected] = useState(null)
  const [timeline, setTimeline] = useState({ loading: false, events: [], error: null })

  // The list is the source of truth; the stream only keeps it current between loads. It is
  // reloaded every time the stream (re)connects, so nothing that happened while it was
  // down is missed.
  const load = useCallback(async () => {
    try {
      const res = await get(`/orders?accountId=${ACCOUNT_ID}&limit=200`)
      // Server order and rows, except where the stream already delivered a newer version.
      setOrders((list) => {
        const shown = new Map(list.map((o) => [o.id, o]))
        return (res.orders ?? []).map((o) => {
          const current = shown.get(o.id)
          return current && (current.version ?? 0) > (o.version ?? 0) ? current : o
        })
      })
      setLoadState({ loading: false, error: null })
    } catch (err) {
      setLoadState({ loading: false, error: err.message })
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  useEffect(
    () =>
      openEventStream('/events/stream', {
        onStatus: (state) => {
          setStream(state)
          if (state === 'live') load()
        },
        onEvent: (topic, envelope) => {
          const order = envelope?.payload?.order
          if (topic === 'orders.events' && order?.accountId === ACCOUNT_ID) {
            setOrders((list) => mergeOrder(list, order))
          }
        },
      }),
    [load],
  )

  const selectOrder = useCallback(async (order) => {
    setSelected(order)
    setTimeline({ loading: true, events: [], error: null })
    try {
      const res = await get(`/orders/${order.id}/events`)
      setTimeline({ loading: false, events: res.events ?? [], error: null })
    } catch (err) {
      setTimeline({ loading: false, events: [], error: err.message })
    }
  }, [])

  const onSubmitted = useCallback(
    (order) => {
      setOrders((list) => mergeOrder(list, order))
      selectOrder(order)
    },
    [selectOrder],
  )

  return (
    <div className="page">
      <div className="page-head">
        <h1>Order Blotter</h1>
        <p className="page-lede">
          Orders on account <span className="mono">{ACCOUNT_ID}</span> as they move through intake and
          pre-trade risk. Updates arrive live from the event stream.{' '}
          <Badge status={stream === 'live' ? 'healthy' : 'warning'}>{STREAM_LABEL[stream]}</Badge>
        </p>
      </div>

      <OrderTicket onSubmitted={onSubmitted} />

      <Card title="Orders">
        {loadState.loading && <p className="empty-state">Loading orders…</p>}
        {loadState.error && <p className="error-banner">Could not load orders: {loadState.error}</p>}
        {!loadState.loading && !loadState.error && orders.length === 0 && (
          <p className="empty-state">No orders yet. Submit one with the ticket above.</p>
        )}
        {orders.length > 0 && (
          <table className="data-table">
            <thead>
              <tr>
                <th>Order ID</th>
                <th>Symbol</th>
                <th>Side</th>
                <th>Qty</th>
                <th>Type</th>
                <th>Limit</th>
                <th>Filled</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr
                  key={o.id}
                  onClick={() => selectOrder(o)}
                  aria-selected={selected?.id === o.id}
                  style={{ cursor: 'pointer' }}
                >
                  <td className="mono">{o.clientOrderId}</td>
                  <td>{o.symbol}</td>
                  <td>
                    <span className={o.side === 'BUY' ? 'side-buy' : 'side-sell'}>{o.side}</span>
                  </td>
                  <td>{o.quantity}</td>
                  <td>{o.orderType}</td>
                  <td>{price(o.limitPrice)}</td>
                  <td>{o.filledQuantity}</td>
                  <td>
                    <Badge status={STATUS_TONE[o.status] || 'low'}>{o.status}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {selected && (
        <Card title={`Lifecycle — ${selected.clientOrderId}`} subtitle="Every state change, from the order_events log">
          {timeline.loading && <p className="empty-state">Loading lifecycle…</p>}
          {timeline.error && <p className="error-banner">Could not load lifecycle: {timeline.error}</p>}
          {!timeline.loading && !timeline.error && (
            <ol className="timeline">
              {timeline.events.map((e) => (
                <li key={e.sequence}>
                  <span className="mono">{new Date(e.occurredAt).toLocaleTimeString()}</span>{' '}
                  <Badge status={STATUS_TONE[e.toStatus] || 'low'}>{e.toStatus}</Badge>{' '}
                  <span>{e.actor}</span>
                  {e.payload?.reasons?.length > 0 && <span> — {e.payload.reasons.join('; ')}</span>}
                </li>
              ))}
            </ol>
          )}
        </Card>
      )}
    </div>
  )
}

function OrderTicket({ onSubmitted }) {
  const [form, setForm] = useState({ symbol: 'AAPL', side: 'BUY', quantity: '100', orderType: 'LIMIT', limitPrice: '' })
  const [state, setState] = useState({ submitting: false, error: null, reasons: [] })

  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }))

  async function submit(e) {
    e.preventDefault()
    setState({ submitting: true, error: null, reasons: [] })
    try {
      const res = await post('/orders', {
        clientOrderId: `T-${Date.now()}`,
        accountId: ACCOUNT_ID,
        symbol: form.symbol.trim().toUpperCase(),
        side: form.side,
        orderType: form.orderType,
        quantity: Number(form.quantity),
        ...(form.orderType === 'LIMIT' ? { limitPrice: Number(form.limitPrice) } : {}),
      })
      setState({ submitting: false, error: null, reasons: [] })
      onSubmitted(res.order)
    } catch (err) {
      // A risk rejection still created an order (REJECTED, on record); show it with its reasons.
      if (err instanceof ApiError && err.body?.order) onSubmitted(err.body.order)
      setState({ submitting: false, error: err.message, reasons: err.body?.risk?.reasons ?? [] })
    }
  }

  return (
    <Card title="Order ticket" subtitle="Paper trading only: no real order leaves this machine">
      <form className="inline-form" onSubmit={submit} aria-label="Order ticket">
        <label>
          Symbol
          <input value={form.symbol} onChange={set('symbol')} required maxLength={20} />
        </label>
        <label>
          Side
          <select value={form.side} onChange={set('side')}>
            <option value="BUY">BUY</option>
            <option value="SELL">SELL</option>
          </select>
        </label>
        <label>
          Quantity
          <input type="number" min="1" step="1" value={form.quantity} onChange={set('quantity')} required />
        </label>
        <label>
          Type
          <select value={form.orderType} onChange={set('orderType')}>
            <option value="LIMIT">LIMIT</option>
            <option value="MARKET">MARKET</option>
          </select>
        </label>
        {form.orderType === 'LIMIT' && (
          <label>
            Limit price ($)
            <input type="number" min="0.01" step="0.01" value={form.limitPrice} onChange={set('limitPrice')} required />
          </label>
        )}
        <button type="submit" disabled={state.submitting}>
          {state.submitting ? 'Submitting…' : 'Submit order'}
        </button>
      </form>
      {state.error && (
        <div className="error-banner" role="alert">
          {state.reasons.length > 1 ? (
            <ul>
              {state.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : (
            state.error
          )}
        </div>
      )}
    </Card>
  )
}
