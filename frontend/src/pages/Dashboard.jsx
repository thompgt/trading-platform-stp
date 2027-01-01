import { useCallback, useState } from 'react'
import { Link } from 'react-router-dom'
import { getAccount, getBreaks, getDailyRuns, listOrders, runDailyClose } from '../api/backend.js'
import Positions from '../components/portfolio/Positions.jsx'
import { Badge, Card, StatTile } from '../components/ui.jsx'
import { gainTone, money, number, signedMoney } from '../lib/format.js'
import { useLoad } from '../lib/useLoad.js'
import { ACCOUNT_ID, STATUS_TONE } from './OrderBlotter.jsx'

const OPEN = ['WORKING', 'PARTIALLY_FILLED']

export default function Dashboard() {
  const account = useLoad(useCallback(() => getAccount(ACCOUNT_ID), []))
  const orders = useLoad(useCallback(async () => {
    // Two exact counts: a page of recent orders could miss an old one still open.
    const [recent, ...open] = await Promise.all([
      listOrders({ accountId: ACCOUNT_ID, limit: 6 }),
      ...OPEN.map((status) => listOrders({ accountId: ACCOUNT_ID, status, limit: 1 })),
    ])
    return { recent: recent.orders, open: open.reduce((n, page) => n + page.total, 0) }
  }, []))
  const breaks = useLoad(getBreaks)
  const runs = useLoad(getDailyRuns)
  const pending = breaks.data?.breaks.filter((b) => b.status === 'PENDING_APPROVAL')
  const failures = [...new Set([account.error, orders.error, breaks.error, runs.error].filter(Boolean))]

  return (
    <div className="page">
      <div className="page-head">
        <h1>Dashboard</h1>
        <p className="page-lede">
          Account <span className="mono">{ACCOUNT_ID}</span> and the work waiting on it. Paper trading only.
        </p>
      </div>
      {failures.map((message) => <p className="error-banner" key={message}>{message}</p>)}

      <div className="stat-grid">
        <StatTile label="Account value" value={money(account.data?.equity)} />
        <StatTile
          label="P&L today" value={signedMoney(account.data?.dayPnl.total)} deltaTone={gainTone(account.data?.dayPnl.total)}
          delta={account.data && `${signedMoney(account.data.dayPnl.realised)} realised, ${signedMoney(account.data.dayPnl.unrealised)} unrealised`}
        />
        <StatTile label="Open orders" value={orders.data ? orders.data.open : '—'} />
        <StatTile label="Breaks to decide" value={pending ? pending.length : '—'} />
      </div>

      <Card title="Positions">
        {account.data ? <Positions positions={account.data.positions} /> : <p className="empty-state">{account.loading ? 'Loading…' : 'Not available.'}</p>}
      </Card>

      <div className="two-col">
        <Card title="Latest orders">
          {orders.data?.recent.length === 0 && <p className="empty-state">No orders yet. <Link to="/orders">Place one</Link>.</p>}
          <ul className="simple-list">
            {(orders.data?.recent ?? []).map((o) => (
              <li key={o.id}>
                <span className="simple-list-text">
                  <span className={o.side === 'BUY' ? 'side-buy' : 'side-sell'}>{o.side}</span> {number(o.quantity)}{' '}
                  <span className="mono">{o.symbol}</span>
                </span>
                <Badge status={STATUS_TONE[o.status]}>{o.status}</Badge>
              </li>
            ))}
          </ul>
        </Card>
        <div className="stack">
          <Card title="Breaks to decide">
            {pending?.length === 0 && <p className="empty-state">Nothing is waiting.</p>}
            <ul className="simple-list">
              {(pending ?? []).slice(0, 6).map((b) => (
                <li key={b.id}>
                  <span className="simple-list-text">{b.breakType.replaceAll('_', ' ').toLowerCase()} {b.symbol && <span className="mono">{b.symbol}</span>}</span>
                  <span className="simple-list-meta">{new Date(b.reportedAt).toLocaleDateString()}</span>
                </li>
              ))}
            </ul>
          </Card>
          <DailyClose runs={runs} onDone={() => { account.reload(); breaks.reload() }} />
        </div>
      </div>
    </div>
  )
}

const RUN_TONE = { COMPLETED: 'healthy', RUNNING: 'warning', FAILED: 'alert' }

function DailyClose({ runs, onDone }) {
  const [state, setState] = useState({ busy: false, error: null })
  async function run() {
    setState({ busy: true, error: null })
    try {
      await runDailyClose()
      setState({ busy: false, error: null })
    } catch (err) {
      setState({ busy: false, error: err.message })
    }
    runs.reload()
    onDone()
  }
  return (
    <Card title="Daily close" subtitle="Refreshes prices, applies splits and dividends, records the day and reconciles the books">
      <div className="sim-controls">
        <button type="button" onClick={run} disabled={state.busy}>{state.busy ? 'Running…' : 'Run now'}</button>
      </div>
      {state.error && <p className="error-banner" role="alert">{state.error}</p>}
      {runs.data?.runs.length === 0 && <p className="empty-state">Not run yet.</p>}
      <ul className="simple-list">
        {(runs.data?.runs ?? []).slice(0, 4).map((r) => (
          <li key={r.date}>
            <span className="simple-list-time">{r.date}</span>
            <span className="simple-list-text">{describe(r.result)}</span>
            <Badge status={RUN_TONE[r.status]}>{r.status}</Badge>
          </li>
        ))}
      </ul>
    </Card>
  )
}

function describe(result) {
  if (!result) return ''
  if (result.error) return result.error
  const parts = [`${result.refreshed.length} symbols refreshed`]
  if (result.notRefreshed.length > 0) parts.push(`${result.notRefreshed.length} not up to date`)
  if (result.dataIssues.length > 0) parts.push(`${result.dataIssues.length} data warnings`)
  // Runs from before this was reported do not have it.
  for (const { accountId, reason, kept } of result.snapshotsSkipped ?? []) {
    parts.push(`${accountId} ${kept ? 'keeps its earlier snapshot' : 'not recorded'}: ${reason}`)
  }
  if (result.unreconciled.length > 0) parts.push('books do not reconcile')
  return parts.join(', ')
}
