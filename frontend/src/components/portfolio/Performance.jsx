import { useCallback, useState } from 'react'
import { getPerformance } from '../../api/backend.js'
import { signedMoney, signedPct } from '../../lib/format.js'
import { useLoad } from '../../lib/useLoad.js'
import LineSeriesChart from '../charts/LineSeriesChart.jsx'
import { Card, StatTile } from '../ui.jsx'

const PERIODS = [
  { label: '1 month', days: 30 },
  { label: '3 months', days: 91 },
  { label: '1 year', days: 365 },
  { label: 'Since opening', days: null },
]
const daysAgo = (days) => (days == null ? undefined : new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10))

/** Returns against a benchmark over a chosen period. */
export default function Performance({ accountId, refreshKey }) {
  const [period, setPeriod] = useState(PERIODS.at(-1))
  const [benchmark, setBenchmark] = useState('SPY')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refreshKey only asks for a reload
  const load = useCallback(() => getPerformance(accountId, { from: daysAgo(period.days), benchmark }), [accountId, period, benchmark, refreshKey])
  const { data, error, loading } = useLoad(load)

  return (
    <Card title="Performance" subtitle="From end-of-day snapshots and the value now. The benchmark counts its dividends.">
      <div className="inline-form">
        <label>
          Period
          <select value={period.label} onChange={(e) => setPeriod(PERIODS.find((p) => p.label === e.target.value))}>
            {PERIODS.map((p) => <option key={p.label}>{p.label}</option>)}
          </select>
        </label>
        <BenchmarkForm value={benchmark} onChange={setBenchmark} />
      </div>
      {loading && <p className="empty-state">Loading performance…</p>}
      {error && <p className="error-banner">Could not load performance: {error}</p>}
      {data && (
        <>
          <div className="stat-grid">
            <StatTile label="Time-weighted return" value={signedPct(data.timeWeighted.pct)} delta={annual(data.timeWeighted) ?? 'Ignores when money was added'} />
            <StatTile label="Money-weighted return" value={signedPct(data.moneyWeighted.pct)} delta={annual(data.moneyWeighted) ?? 'Counts when money was added'} />
            <StatTile
              label={`${data.benchmark.symbol} over the same period`}
              value={signedPct(data.benchmark.pct)}
              delta={data.benchmark.pct == null ? `Fetch ${data.benchmark.symbol} prices to compare` : `${signedPct(data.timeWeighted.pct - data.benchmark.pct)} ahead`.replace(/^-(.*) ahead$/, '$1 behind')}
            />
          </div>
          {data.series.length < 3 ? (
            <p className="empty-state">The chart fills in as the daily close records a snapshot each trading day.</p>
          ) : (
            <LineSeriesChart
              data={data.series} xKey="date" yKey="portfolioPct" label="Portfolio" formatY={(v) => `${v.toFixed(1)}%`}
              referenceValue={0} compare={{ yKey: 'benchmarkPct', label: data.benchmark.symbol }}
            />
          )}
          <details>
            <summary>Daily values</summary>
            <table className="data-table">
              <thead>
                <tr><th>Date</th><th>Value</th><th>Portfolio</th><th>{data.benchmark.symbol}</th></tr>
              </thead>
              <tbody>
                {[...data.series].reverse().map((p, i) => (
                  <tr key={`${p.date}-${i}`}>
                    <td className="mono">{p.date}</td>
                    <td>{signedMoney(p.equity).replace('+', '')}</td>
                    <td>{signedPct(p.portfolioPct)}</td>
                    <td>{signedPct(p.benchmarkPct)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
    </Card>
  )
}

const annual = ({ annualisedPct }) => (annualisedPct == null ? null : `${signedPct(annualisedPct)} a year`)

function BenchmarkForm({ value, onChange }) {
  const [text, setText] = useState(value)
  return (
    <form
      className="inline-form"
      onSubmit={(e) => {
        e.preventDefault()
        onChange(text.trim().toUpperCase())
      }}
    >
      <label>
        Benchmark
        <input value={text} onChange={(e) => setText(e.target.value)} required maxLength={32} />
      </label>
      <button type="submit">Compare</button>
    </form>
  )
}
