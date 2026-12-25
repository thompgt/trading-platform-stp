import { useCallback, useEffect, useState } from 'react'
import { Card } from './ui.jsx'
import { getTradingStatus, haltTrading, resumeTrading } from '../api/backend.js'

const REFRESH_MS = 30_000
const when = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })

/** Whether the market is open, and the switch that stops all trading. */
export default function TradingStatus({ onChanged }) {
  const [status, setStatus] = useState(null)
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState(false)
  const [state, setState] = useState({ busy: false, error: null })

  const load = useCallback(async () => {
    try {
      setStatus(await getTradingStatus())
      setState((s) => ({ ...s, error: null }))
    } catch (err) {
      setState((s) => ({ ...s, error: err.message }))
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => clearInterval(timer)
  }, [load])

  async function run(action) {
    setState({ busy: true, error: null })
    try {
      await action()
      setAsking(false)
      setReason('')
      setState({ busy: false, error: null })
      await load()
      onChanged?.()
    } catch (err) {
      setState({ busy: false, error: err.message })
    }
  }

  const halt = status?.halt
  return (
    <Card title="Trading status">
      {status && !halt && (
        <p>
          {status.marketOpen
            ? 'The US stock market is open.'
            : `The US stock market is closed. Stock orders wait and can fill from ${when(status.nextOpen)}.`}
        </p>
      )}
      {halt && (
        <div className="error-banner" role="alert">
          All trading is stopped: {halt.reason}. Since {when(halt.haltedAt)}. Open orders cancelled: {halt.cancelledOrders}.
        </div>
      )}
      {halt && (
        <div className="inline-form">
          <button type="button" disabled={state.busy} onClick={() => run(resumeTrading)}>Resume trading</button>
        </div>
      )}
      {status && !halt && !asking && (
        <div className="inline-form">
          <button type="button" onClick={() => setAsking(true)}>Stop all trading…</button>
        </div>
      )}
      {status && !halt && asking && (
        <form
          className="inline-form" aria-label="Stop all trading"
          onSubmit={(e) => {
            e.preventDefault()
            run(() => haltTrading(reason.trim()))
          }}
        >
          <label>
            Reason
            <input value={reason} required maxLength={500} pattern=".*\S.*" onChange={(e) => setReason(e.target.value)} />
          </label>
          <button type="submit" disabled={state.busy}>Cancel every order and stop</button>
          <button type="button" disabled={state.busy} onClick={() => setAsking(false)}>Keep trading</button>
        </form>
      )}
      {state.error && <p className="error-banner" role="alert">{state.error}</p>}
    </Card>
  )
}
