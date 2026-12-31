import { useCallback, useEffect, useRef, useState } from 'react'
import { Card, Badge } from '../components/ui.jsx'
import ExecutionCost from '../components/ExecutionCost.jsx'
import OrderFilters, { NO_FILTERS } from '../components/OrderFilters.jsx'
import OrderPreview from '../components/OrderPreview.jsx'
import RestrictedList from '../components/RestrictedList.jsx'
import TradingStatus from '../components/TradingStatus.jsx'
import { get, post, ApiError } from '../api/client.js'
import { amendOrder, cancelOrder, exportOrders, getLots, listOrders, previewOrder } from '../api/backend.js'
import { openEventStream } from '../api/eventStream.js'

/** The account a fresh install trades on (seeded by backend migration 004). */
export const ACCOUNT_ID = 'PAPER-001'

export const STATUS_TONE = {
  NEW: 'warning',
  PENDING_RISK: 'warning',
  WORKING: 'warning',
  PARTIALLY_FILLED: 'warning',
  FILLED: 'healthy',
  ALLOCATED: 'healthy',
  SETTLED: 'healthy',
  REJECTED: 'alert',
  CANCELLED: 'low',
  EXPIRED: 'low',
}

const EVENT_LABEL = { ORDER_AMENDED: 'AMENDED', ORDER_AMEND_REJECTED: 'AMEND REFUSED' }

const STREAM_LABEL = { connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…' }

const PAGE_SIZE = 50
/** Events come in bursts, several per order; the list is reloaded once per burst. */
const RELOAD_MS = 500

/** Newest first; an update replaces the row only if it is not older than what is shown. */
export function mergeOrder(list, incoming) {
  const index = list.findIndex((o) => o.id === incoming.id)
  if (index === -1) {
    const older = list.findIndex((o) => !(o.createdAt > incoming.createdAt))
    return older === -1 ? [...list, incoming] : list.toSpliced(older, 0, incoming)
  }
  if ((incoming.version ?? 0) < (list[index].version ?? 0)) return list
  const next = [...list]
  next[index] = { ...list[index], ...incoming }
  return next
}

/** The selected order, brought up to date by a newer copy of itself. */
const refreshed = (selected, incoming) =>
  selected && incoming?.id === selected.id && (incoming.version ?? 0) >= (selected.version ?? 0) ? { ...selected, ...incoming } : selected

const price = (value) => (value == null ? 'MKT' : `$${Number(value).toFixed(2)}`)

export default function OrderBlotter() {
  const [orders, setOrders] = useState([])
  const [total, setTotal] = useState(0)
  const [filters, setFilters] = useState(NO_FILTERS)
  const [page, setPage] = useState(0)
  const [exporting, setExporting] = useState({ busy: false, error: null })
  const [loadState, setLoadState] = useState({ loading: true, error: null })
  const [stream, setStream] = useState('connecting')
  const [selected, setSelected] = useState(null)
  const [timeline, setTimeline] = useState({ loading: false, events: [], error: null })

  // The list is the source of truth; the stream only keeps it current between loads. It is
  // reloaded every time the stream (re)connects, so nothing that happened while it was
  // down is missed.
  const latest = useRef(0)
  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      const res = await listOrders({ accountId: ACCOUNT_ID, ...filters, limit: PAGE_SIZE, offset: page * PAGE_SIZE })
      // The filters or page changed while this was on its way.
      if (mine !== latest.current) return
      const count = res.total ?? res.orders?.length ?? 0
      setTotal(count)
      // The last page can empty while it is open, when orders stop matching the filters.
      if (page > 0 && page * PAGE_SIZE >= count) setPage(Math.max(0, Math.ceil(count / PAGE_SIZE) - 1))
      // Server order and rows, except where the stream already delivered a newer version.
      setOrders((list) => {
        const shown = new Map(list.map((o) => [o.id, o]))
        return (res.orders ?? []).map((o) => {
          const current = shown.get(o.id)
          return current && (current.version ?? 0) > (o.version ?? 0) ? current : o
        })
      })
      setSelected((s) => refreshed(s, res.orders?.find((o) => o.id === s?.id)))
      setLoadState({ loading: false, error: null })
    } catch (err) {
      if (mine === latest.current) setLoadState({ loading: false, error: err.message })
    }
  }, [filters, page])

  useEffect(() => {
    load()
  }, [load])

  // Only the first page of the whole list can take in a new row by itself. Anywhere else, whether
  // an order belongs is the server's answer, so rows shown are updated and the rest waits for a reload.
  const whole = page === 0 && filters === NO_FILTERS
  const show = useCallback(
    (order) => {
      setOrders((list) => (whole || list.some((o) => o.id === order.id) ? mergeOrder(list, order).slice(0, PAGE_SIZE) : list))
      setSelected((s) => refreshed(s, order))
    },
    [whole],
  )

  // Kept in a ref so that turning a page does not close and reopen the stream.
  const live = useRef({})
  useEffect(() => {
    live.current = { load, show }
  }, [load, show])
  useEffect(() => {
    let timer = null
    const close = openEventStream('/events/stream', {
      onStatus: (state) => {
        setStream(state)
        if (state === 'live') live.current.load()
      },
      onEvent: (topic, envelope) => {
        const order = envelope?.payload?.order
        if (topic !== 'orders.events' || order?.accountId !== ACCOUNT_ID) return
        live.current.show(order)
        timer ??= setTimeout(() => {
          timer = null
          live.current.load()
        }, RELOAD_MS)
      },
    })
    return () => {
      clearTimeout(timer)
      close()
    }
  }, [])

  async function exportCsv() {
    setExporting({ busy: true, error: null })
    try {
      await exportOrders({ accountId: ACCOUNT_ID, ...filters })
      setExporting({ busy: false, error: null })
    } catch (err) {
      setExporting({ busy: false, error: err.message })
    }
  }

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
      show(order)
      selectOrder(order)
    },
    [selectOrder, show],
  )

  // Kept current by the stream, also while its row is on another page or filtered out.
  const current = selected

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

      <TradingStatus onChanged={load} />

      <OrderTicket onSubmitted={onSubmitted} />

      <RestrictedList />

      <Card title="Orders">
        <OrderFilters
          applied={filters}
          onApply={(next) => {
            setFilters(Object.values(next).some(Boolean) ? next : NO_FILTERS)
            setPage(0)
          }}
          onExport={exportCsv}
          exporting={exporting.busy}
        />
        {exporting.error && <p className="error-banner" role="alert">Could not export: {exporting.error}</p>}
        {loadState.loading && <p className="empty-state">Loading orders…</p>}
        {loadState.error && <p className="error-banner">Could not load orders: {loadState.error}</p>}
        {!loadState.loading && !loadState.error && orders.length === 0 && (
          <p className="empty-state">{filters === NO_FILTERS ? 'No orders yet. Submit one with the ticket above.' : 'No orders match these filters.'}</p>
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
                <th>In force</th>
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
                  <td>{o.timeInForce}</td>
                  <td>{o.filledQuantity}</td>
                  <td>
                    <Badge status={STATUS_TONE[o.status] || 'low'}>{o.status}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {total > PAGE_SIZE && (
          <nav className="inline-form" aria-label="Order pages">
            <button type="button" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>Newer</button>
            <span className="form-note">
              {page * PAGE_SIZE + 1}–{Math.min(total, (page + 1) * PAGE_SIZE)} of {total}
            </span>
            <button type="button" disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => setPage((p) => p + 1)}>Older</button>
          </nav>
        )}
      </Card>

      {selected && ['WORKING', 'PARTIALLY_FILLED'].includes(selected.status) && (
        <ChangeOrder key={`${selected.id}-${selected.version}`} order={selected} onChanged={onSubmitted} />
      )}

      {selected?.filledQuantity > 0 && <ExecutionCost key={selected.id} orderId={selected.id} filledQuantity={selected.filledQuantity} />}

      {selected && (
        <Card title={`Lifecycle — ${selected.clientOrderId}`} subtitle="Every state change, from the order_events log">
          {timeline.loading && <p className="empty-state">Loading lifecycle…</p>}
          {timeline.error && <p className="error-banner">Could not load lifecycle: {timeline.error}</p>}
          {!timeline.loading && !timeline.error && (
            <ol className="timeline">
              {timeline.events.map((e) => (
                <li key={e.sequence}>
                  <span className="mono">{new Date(e.occurredAt).toLocaleTimeString()}</span>{' '}
                  <Badge status={STATUS_TONE[e.toStatus] || 'low'}>{EVENT_LABEL[e.eventType] ?? e.toStatus}</Badge>{' '}
                  <span>{e.actor}</span>
                  {e.payload?.reason && <span> — {e.payload.reason}</span>}
                  {e.payload?.to && <span> — {e.payload.to.quantity} at {price(e.payload.to.limitPrice)}</span>}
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

/** Amend or cancel an open order. */
function ChangeOrder({ order, onChanged }) {
  const [form, setForm] = useState({ quantity: String(order.quantity), limitPrice: String(order.limitPrice ?? '') })
  const [state, setState] = useState({ busy: false, error: null })
  const isLimit = order.orderType === 'LIMIT'
  const changed = Number(form.quantity) !== order.quantity || (isLimit && Number(form.limitPrice) !== order.limitPrice)

  async function run(action) {
    setState({ busy: true, error: null })
    try {
      const res = await action()
      setState({ busy: false, error: null })
      onChanged(res.order)
    } catch (err) {
      setState({ busy: false, error: (err.body?.risk?.reasons ?? [err.message]).join('; ') })
    }
  }

  return (
    <Card
      title={`Change ${order.clientOrderId}`}
      subtitle={`${order.filledQuantity} of ${order.quantity} filled${order.expiresAt ? `, lapses ${new Date(order.expiresAt).toLocaleString()}` : ''}`}
    >
      <form
        className="inline-form" aria-label="Change order"
        onSubmit={(e) => {
          e.preventDefault()
          // The version shown here, so a change made elsewhere meanwhile is not overwritten.
          run(() => amendOrder(order.id, {
            quantity: Number(form.quantity), ...(isLimit ? { limitPrice: Number(form.limitPrice) } : {}), version: order.version,
          }))
        }}
      >
        <label>
          Total quantity
          <input type="number" min={order.filledQuantity + 1} step="1" value={form.quantity} required
            onChange={(e) => setForm((f) => ({ ...f, quantity: e.target.value }))} />
        </label>
        {isLimit && (
          <label>
            Limit price ($)
            <input type="number" min="0.01" step="0.01" value={form.limitPrice} required
              onChange={(e) => setForm((f) => ({ ...f, limitPrice: e.target.value }))} />
          </label>
        )}
        <button type="submit" disabled={state.busy || !changed}>Amend order</button>
        <button type="button" disabled={state.busy} onClick={() => run(() => cancelOrder(order.id))}>Cancel order</button>
      </form>
      {state.error && <p className="error-banner" role="alert">{state.error}</p>}
    </Card>
  )
}

const IDLE = { submitting: false, previewing: false, error: null, reasons: [], duplicate: false }

function OrderTicket({ onSubmitted }) {
  const [form, setForm] = useState({ symbol: 'AAPL', side: 'BUY', quantity: '100', orderType: 'LIMIT', limitPrice: '', timeInForce: 'DAY' })
  const [lots, setLots] = useState({ open: [], chosen: [], error: null })
  const [state, setState] = useState(IDLE)
  const [preview, setPreview] = useState(null)
  // Bumped by every change to the ticket, so an answer about earlier terms is not shown for these.
  const edition = useRef(0)
  const changed = () => {
    edition.current++
    setPreview(null)
    setState(IDLE)
  }

  const set = (field) => (e) => {
    changed()
    setForm((f) => ({ ...f, [field]: e.target.value }))
    if (field === 'symbol' || field === 'side') setLots({ open: [], chosen: [], error: null })
  }

  async function chooseLots() {
    try {
      const { lots: open } = await getLots(ACCOUNT_ID, form.symbol.trim().toUpperCase())
      setLots({ open, chosen: [], error: open.length === 0 ? `No open ${form.symbol.toUpperCase()} lots` : null })
    } catch (err) {
      setLots({ open: [], chosen: [], error: err.message })
    }
  }
  const toggleLot = (id) => {
    changed()
    setLots((l) => ({ ...l, chosen: l.chosen.includes(id) ? l.chosen.filter((c) => c !== id) : [...l.chosen, id] }))
  }

  const terms = () => ({
    accountId: ACCOUNT_ID,
    symbol: form.symbol.trim().toUpperCase(),
    side: form.side,
    orderType: form.orderType,
    quantity: Number(form.quantity),
    timeInForce: form.timeInForce,
    ...(lots.chosen.length > 0 ? { lotIds: lots.chosen } : {}),
    ...(form.orderType === 'LIMIT' ? { limitPrice: Number(form.limitPrice) } : {}),
  })

  async function showPreview(e) {
    if (!e.currentTarget.form.reportValidity()) return
    const order = terms()
    const mine = ++edition.current
    setState({ ...IDLE, previewing: true })
    try {
      const answer = await previewOrder(order)
      if (mine !== edition.current) return
      setPreview({ order, preview: answer })
      setState(IDLE)
    } catch (err) {
      if (mine === edition.current) setState({ ...IDLE, error: err.message })
    }
  }

  async function submit({ allowDuplicate = false } = {}) {
    edition.current++
    setPreview(null)
    setState({ ...IDLE, submitting: true })
    try {
      const res = await post('/orders', { clientOrderId: `T-${Date.now()}`, ...terms(), ...(allowDuplicate ? { allowDuplicate } : {}) })
      setState(IDLE)
      setLots({ open: [], chosen: [], error: null })
      onSubmitted(res.order)
    } catch (err) {
      // A risk rejection still created an order (REJECTED, on record); show it with its reasons.
      if (err instanceof ApiError && err.body?.order) onSubmitted(err.body.order)
      const duplicate = err.body?.kind === 'possible_duplicate'
      const { clientOrderId } = err.body?.duplicateOf ?? {}
      setState({
        ...IDLE,
        duplicate,
        error: duplicate ? `Not sent: you sent the same order, ${clientOrderId}, a few minutes ago.` : err.message,
        reasons: err.body?.risk?.reasons ?? [],
      })
    }
  }

  return (
    <>
    <Card title="Order ticket" subtitle="Paper trading only: no real order leaves this machine">
      <form
        className="inline-form" aria-label="Order ticket"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <label>
          Symbol
          <input value={form.symbol} onChange={set('symbol')} required maxLength={32} />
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
        <label>
          In force
          <select value={form.timeInForce} onChange={set('timeInForce')}>
            <option value="DAY">Day: until the close</option>
            <option value="GTC">Until cancelled (GTC)</option>
            <option value="IOC">Now, cancel the rest (IOC)</option>
            <option value="FOK">All now or nothing (FOK)</option>
          </select>
        </label>
        <button type="submit" disabled={state.submitting}>
          {state.submitting ? 'Submitting…' : 'Submit order'}
        </button>
        <button type="button" disabled={state.submitting || state.previewing} onClick={showPreview}>
          {state.previewing ? 'Checking…' : 'Preview'}
        </button>
      </form>
      {form.side === 'SELL' && (
        <div>
          <button type="button" className="link-button" onClick={chooseLots}>Choose tax lots</button>
          <span className="form-note"> The oldest are sold first otherwise.</span>
          {lots.error && <p className="form-note">{lots.error}</p>}
          {lots.open.map((l) => (
            <label key={l.id} style={{ display: 'block' }}>
              <input type="checkbox" checked={lots.chosen.includes(l.id)} onChange={() => toggleLot(l.id)} /> {l.remaining} bought{' '}
              {l.openedOn}, cost ${l.cost.toFixed(2)}
            </label>
          ))}
        </div>
      )}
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
      {state.duplicate && (
        <div className="inline-form">
          <button type="button" onClick={() => submit({ allowDuplicate: true })}>Send it anyway</button>
        </div>
      )}
    </Card>
    {preview && <OrderPreview {...preview} />}
    </>
  )
}
