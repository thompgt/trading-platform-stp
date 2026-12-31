import { useState } from 'react'
import { Card } from './ui.jsx'
import { getRestrictions, liftRestriction, restrictSymbol } from '../api/backend.js'
import { useLoad } from '../lib/useLoad.js'

/** Symbols the account holder has put off limits. */
export default function RestrictedList() {
  const { data, error, loading, reload } = useLoad(getRestrictions)
  const [form, setForm] = useState({ symbol: '', reason: '' })
  const [state, setState] = useState({ busy: false, error: null })

  async function run(action) {
    setState({ busy: true, error: null })
    try {
      await action()
      setState({ busy: false, error: null })
      return true
    } catch (err) {
      setState({ busy: false, error: err.message })
      return false
    } finally {
      reload()
    }
  }

  return (
    <Card title="Restricted list" subtitle="In these symbols, and contracts on them, orders may only reduce a position. Orders already open are left alone.">
      {error && <p className="error-banner">Could not load the restricted list: {error}</p>}
      {!loading && !error && data.restrictions.length === 0 && <p className="empty-state">No symbol is restricted.</p>}
      {data?.restrictions.length > 0 && (
        <table className="data-table">
          <thead>
            <tr><th>Symbol</th><th>Reason</th><th>Since</th><th></th></tr>
          </thead>
          <tbody>
            {data.restrictions.map((r) => (
              <tr key={r.symbol}>
                <td className="mono">{r.symbol}</td>
                <td>{r.reason}</td>
                <td>{new Date(r.restrictedAt).toLocaleDateString()}</td>
                <td>
                  <button type="button" className="link-button" disabled={state.busy} aria-label={`Lift the restriction on ${r.symbol}`}
                    onClick={() => run(() => liftRestriction(r.symbol))}>Lift</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form
        className="inline-form" aria-label="Restrict a symbol"
        onSubmit={async (e) => {
          e.preventDefault()
          if (await run(() => restrictSymbol(form.symbol.trim(), form.reason.trim()))) setForm({ symbol: '', reason: '' })
        }}
      >
        <label>
          Symbol to restrict
          <input value={form.symbol} required maxLength={32} pattern=".*\S.*" onChange={(e) => setForm((f) => ({ ...f, symbol: e.target.value }))} />
        </label>
        <label>
          Why
          <input value={form.reason} required maxLength={500} pattern=".*\S.*" onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))} />
        </label>
        <button type="submit" disabled={state.busy}>Restrict</button>
      </form>
      {state.error && <p className="error-banner" role="alert">{state.error}</p>}
    </Card>
  )
}
