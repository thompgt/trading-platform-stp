import { useState } from 'react'

export const NO_FILTERS = { symbol: '', side: '', status: '', from: '', to: '' }

const STATUSES = [
  ['WORKING', 'Working'], ['PARTIALLY_FILLED', 'Partly filled'], ['FILLED', 'Filled'], ['ALLOCATED', 'Allocated'], ['SETTLED', 'Settled'],
  ['REJECTED', 'Rejected'], ['CANCELLED', 'Cancelled'], ['EXPIRED', 'Expired'],
]

/** Narrows the order list. Nothing changes until the filters are applied. */
export default function OrderFilters({ applied, onApply, onExport, exporting }) {
  const [form, setForm] = useState(applied)
  const field = (name) => ({ value: form[name], onChange: (e) => setForm((f) => ({ ...f, [name]: e.target.value })) })
  return (
    <form
      className="inline-form" aria-label="Filter orders"
      onSubmit={(e) => {
        e.preventDefault()
        onApply({ ...form, symbol: form.symbol.trim().toUpperCase() })
      }}
    >
      <label>Symbol<input {...field('symbol')} maxLength={32} placeholder="Any" /></label>
      <label>
        Side
        <select {...field('side')}>
          <option value="">Any</option>
          <option value="BUY">Buy</option>
          <option value="SELL">Sell</option>
        </select>
      </label>
      <label>
        Status
        <select {...field('status')}>
          <option value="">Any</option>
          {STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label>From (New York day)<input type="date" {...field('from')} max={form.to || undefined} /></label>
      <label>To<input type="date" {...field('to')} min={form.from || undefined} /></label>
      <button type="submit">Apply filters</button>
      {Object.values(applied).some(Boolean) && (
        <button type="button" onClick={() => { setForm(NO_FILTERS); onApply(NO_FILTERS) }}>Clear</button>
      )}
      <button type="button" disabled={exporting} onClick={onExport}>{exporting ? 'Exporting…' : 'Export CSV'}</button>
    </form>
  )
}
