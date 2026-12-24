import { useCallback, useRef, useState } from 'react'
import { getTransfers, moveCash, setSettlementDays } from '../../api/backend.js'
import { gainClass, signedMoney } from '../../lib/format.js'
import { useLoad } from '../../lib/useLoad.js'
import { Card } from '../ui.jsx'

/** Deposits, withdrawals and when trades settle. */
export default function CashPanel({ account, onChanged }) {
  const { data, error, reload } = useLoad(useCallback(() => getTransfers(account.id), [account.id]))
  const [form, setForm] = useState({ direction: 'DEPOSIT', amount: '' })
  const [state, setState] = useState({ busy: false, error: null })
  // Kept until the transfer succeeds, so pressing the button again after a lost answer moves the money once.
  const reference = useRef(null)

  const change = (field) => (e) => {
    reference.current = null
    setForm((f) => ({ ...f, [field]: e.target.value }))
  }

  async function run(action) {
    setState({ busy: true, error: null })
    try {
      await action()
      setState({ busy: false, error: null })
      onChanged()
    } catch (err) {
      setState({ busy: false, error: err.message })
    }
  }

  const submit = (e) => {
    e.preventDefault()
    run(async () => {
      reference.current ??= `ui-${crypto.randomUUID()}`
      await moveCash(account.id, { ...form, amount: Number(form.amount), reference: reference.current })
      reference.current = null
      setForm((f) => ({ ...f, amount: '' }))
      await reload()
    })
  }

  return (
    <Card title="Cash and settlement" subtitle="Paper money only">
      <form className="inline-form" onSubmit={submit} aria-label="Move cash">
        <label>
          Direction
          <select value={form.direction} onChange={change('direction')}>
            <option value="DEPOSIT">Deposit</option>
            <option value="WITHDRAWAL">Withdraw</option>
          </select>
        </label>
        <label>
          Amount ($)
          <input type="number" min="0.01" step="0.01" value={form.amount} onChange={change('amount')} required />
        </label>
        <button type="submit" disabled={state.busy}>{form.direction === 'DEPOSIT' ? 'Deposit' : 'Withdraw'}</button>
      </form>
      <div className="inline-form">
        <label>
          Trades settle
          <select
            value={account.settlementDays} disabled={state.busy}
            onChange={(e) => run(() => setSettlementDays(account.id, Number(e.target.value)))}
          >
            <option value={0}>Same day (T+0)</option>
            <option value={1}>Next business day (T+1)</option>
          </select>
        </label>
      </div>
      <p className="form-note">A change applies to trades booked from now on.</p>
      {(state.error || error) && <p className="error-banner" role="alert">{state.error ?? error}</p>}
      <ul className="simple-list">
        {(data?.transfers ?? []).slice(0, 8).map((t) => (
          <li key={t.reference}>
            <span className="simple-list-time">{new Date(t.at).toLocaleDateString()}</span>
            <span className="simple-list-text">{t.description}</span>
            <span className={gainClass(t.amount)}>{signedMoney(t.amount)}</span>
          </li>
        ))}
      </ul>
    </Card>
  )
}
