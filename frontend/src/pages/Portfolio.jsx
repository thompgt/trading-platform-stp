import { useCallback, useState } from 'react'
import { getAccount, getCorporateActions, getReconciliations } from '../api/backend.js'
import CashPanel from '../components/portfolio/CashPanel.jsx'
import Performance from '../components/portfolio/Performance.jsx'
import Positions from '../components/portfolio/Positions.jsx'
import TaxPanel from '../components/portfolio/TaxPanel.jsx'
import { Badge, Card, StatTile } from '../components/ui.jsx'
import { gainClass, gainTone, money, number, signedMoney } from '../lib/format.js'
import { useLoad } from '../lib/useLoad.js'
import { ACCOUNT_ID } from './OrderBlotter.jsx'

export default function Portfolio() {
  const { data, error, loading, reload } = useLoad(useCallback(() => getAccount(ACCOUNT_ID), []))
  const [refreshKey, setRefreshKey] = useState(0)
  const onChanged = () => {
    reload()
    setRefreshKey((k) => k + 1)
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1>Portfolio</h1>
        <p className="page-lede">
          What account <span className="mono">{ACCOUNT_ID}</span> holds, is worth and has earned.
        </p>
      </div>
      {loading && <p className="empty-state">Loading portfolio…</p>}
      {error && <p className="error-banner">Could not load the portfolio: {error}</p>}
      {data && (
        <>
          <div className="stat-grid">
            <StatTile label="Account value" value={money(data.equity)} delta={`${signedMoney(data.dayPnl.total)} today`} deltaTone={gainTone(data.dayPnl.total)} />
            <StatTile label="Cash" value={money(data.cash)} delta={data.cash === data.settledCash ? 'All settled' : `${money(data.settledCash)} settled`} />
            <StatTile label="Buying power" value={money(data.buyingPower)} delta="After working orders and margin" />
            <StatTile label="Margin held" value={money(data.margin)} />
          </div>

          <Card title="Profit and loss" subtitle={data.dayPnl.since ? `Today is measured from the ${data.dayPnl.since} close` : 'No earlier close recorded yet, so today covers everything since opening'}>
            <table className="data-table">
              <thead>
                <tr><th /><th>Realised</th><th>Unrealised</th><th>Dividends</th><th>Fees</th><th>Total</th></tr>
              </thead>
              <tbody>
                {[['Today', data.dayPnl], ['Since opening', data.pnl]].map(([label, pnl]) => (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    <td className={gainClass(pnl.realised)}>{signedMoney(pnl.realised)}</td>
                    <td className={gainClass(pnl.unrealised)}>{signedMoney(pnl.unrealised)}</td>
                    <td className={gainClass(pnl.dividends)}>{signedMoney(pnl.dividends)}</td>
                    <td className={gainClass(-pnl.fees)}>{signedMoney(0 - pnl.fees)}</td>
                    <td className={gainClass(pnl.total)}>{signedMoney(pnl.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          <Performance accountId={ACCOUNT_ID} refreshKey={refreshKey} />
          <Card title="Positions"><Positions positions={data.positions} /></Card>
          <TaxPanel accountId={ACCOUNT_ID} />
          <div className="two-col">
            <CashPanel account={data.account} onChanged={onChanged} />
            <div className="stack">
              <CorporateActions />
              <Reconciliations />
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function CorporateActions() {
  const { data, error } = useLoad(useCallback(() => getCorporateActions(ACCOUNT_ID), []))
  return (
    <Card title="Splits and dividends">
      {error && <p className="error-banner">{error}</p>}
      {data?.corporateActions.length === 0 && <p className="empty-state">None received yet.</p>}
      <ul className="simple-list">
        {(data?.corporateActions ?? []).slice(0, 10).map((a) => (
          <li key={`${a.symbol}-${a.type}-${a.exDate}`}>
            <span className="simple-list-time">{a.exDate}</span>
            <span className="simple-list-text">
              <span className="mono">{a.symbol}</span>{' '}
              {a.type === 'SPLIT' ? `${a.ratio} split on ${number(a.quantity)}` : `dividend, ${money(a.amount)} on ${number(a.quantity)}`}
            </span>
            {a.cash !== 0 && <span className={gainClass(a.cash)}>{signedMoney(a.cash)}</span>}
          </li>
        ))}
      </ul>
    </Card>
  )
}

function Reconciliations() {
  const { data, error } = useLoad(useCallback(() => getReconciliations(ACCOUNT_ID), []))
  return (
    <Card title="Daily reconciliation" subtitle="Positions, lots and cash, each checked against a second record">
      {error && <p className="error-banner">{error}</p>}
      {data?.reconciliations.length === 0 && <p className="empty-state">The first one runs with the next daily close.</p>}
      <ul className="simple-list">
        {(data?.reconciliations ?? []).slice(0, 5).map((r) => (
          <li key={r.date}>
            <span className="simple-list-time">{r.date}</span>
            <span className="simple-list-text">
              {r.reconciled ? `${r.checks.length} checks passed` : r.checks.filter((c) => !c.passed).map((c) => c.name.replaceAll('_', ' ').toLowerCase()).join(', ')}
            </span>
            <Badge status={r.reconciled ? 'healthy' : 'alert'}>{r.reconciled ? 'Reconciled' : 'Break'}</Badge>
          </li>
        ))}
      </ul>
    </Card>
  )
}
