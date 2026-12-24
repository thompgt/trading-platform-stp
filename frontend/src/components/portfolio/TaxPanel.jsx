import { useCallback, useState } from 'react'
import { getGains, getLots } from '../../api/backend.js'
import { gainClass, money, number, signedMoney } from '../../lib/format.js'
import { useLoad } from '../../lib/useLoad.js'
import { Card, StatTile } from '../ui.jsx'

const REASONS = { TRADE: '', EXPIRY: 'expired', CASH_IN_LIEU: 'split fraction' }

/** Open lots, and the capital gains report of a year. */
export default function TaxPanel({ accountId }) {
  const thisYear = new Date().getFullYear()
  const [year, setYear] = useState(thisYear)
  const lots = useLoad(useCallback(() => getLots(accountId), [accountId]))
  const gains = useLoad(useCallback(() => getGains(accountId, year), [accountId, year]))
  const report = gains.data

  return (
    <>
      <Card title="Tax lots" subtitle="What is still held, by purchase. Sales take the oldest first unless the order names lots.">
        {lots.error && <p className="error-banner">Could not load lots: {lots.error}</p>}
        {lots.data?.lots.length === 0 && <p className="empty-state">No open lots.</p>}
        {lots.data?.lots.length > 0 && (
          <table className="data-table">
            <thead>
              <tr><th>Symbol</th><th>Opened</th><th>Remaining</th><th>Bought</th><th>Cost</th></tr>
            </thead>
            <tbody>
              {lots.data.lots.map((l) => (
                <tr key={l.id}>
                  <td className="mono">{l.symbol}</td>
                  <td>{l.openedOn}</td>
                  <td>{number(l.remaining)}</td>
                  <td>{number(l.quantity)}</td>
                  <td>{money(l.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card title="Capital gains" subtitle="An estimate for paper trades, not tax advice">
        <div className="inline-form">
          <label>
            Year
            <select value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {Array.from({ length: 5 }, (_, i) => thisYear - i).map((y) => <option key={y}>{y}</option>)}
            </select>
          </label>
        </div>
        {gains.error && <p className="error-banner">Could not load gains: {gains.error}</p>}
        {report && (
          <>
            <div className="stat-grid">
              <StatTile label="Short-term" value={signedMoney(report.shortTerm)} />
              <StatTile label="Long-term" value={signedMoney(report.longTerm)} />
              <StatTile label="Wash-sale losses deferred" value={money(report.washSaleDisallowed)} />
              <StatTile label="Futures, forwards and CFDs" value={signedMoney(report.contracts)} />
            </div>
            {report.sales.length === 0 ? (
              <p className="empty-state">Nothing sold in {year}.</p>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Symbol</th><th>Qty</th><th>Acquired</th><th>Sold</th><th>Proceeds</th><th>Basis</th><th>Gain</th><th>Wash sale</th><th>Term</th>
                  </tr>
                </thead>
                <tbody>
                  {report.sales.map((s, i) => (
                    <tr key={`${s.lotId}-${i}`}>
                      <td className="mono">{s.symbol}</td>
                      <td>{number(s.quantity)}</td>
                      <td>{s.acquiredOn}</td>
                      <td>{s.soldOn} {REASONS[s.reason]}</td>
                      <td>{money(s.proceeds)}</td>
                      <td>{money(s.basis)}</td>
                      <td className={gainClass(s.gain)}>{signedMoney(s.gain)}</td>
                      <td>{s.washSaleDisallowed ? money(s.washSaleDisallowed) : '—'}</td>
                      <td>{s.term === 'LONG' ? 'Long' : 'Short'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </Card>
    </>
  )
}
