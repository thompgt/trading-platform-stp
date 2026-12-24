import { useCallback, useState } from 'react'
import { createInstrument, getInstrument, listInstruments } from '../api/backend.js'
import { Badge, Card, StatTile } from '../components/ui.jsx'
import { money, number } from '../lib/format.js'
import { useLoad } from '../lib/useLoad.js'

const BLANK = { assetClass: 'OPTION', underlying: '', symbol: '', priceSymbol: '', expiresOn: '', optionRight: 'CALL', strike: '', multiplier: '50', marginPct: '10' }

/** The request for a contract, with only the fields its kind has. */
export function toTerms(form) {
  const upper = (s) => s.trim().toUpperCase()
  const margin = { marginRate: Number(form.marginPct) / 100 }
  switch (form.assetClass) {
    case 'OPTION':
      return { assetClass: 'OPTION', underlying: upper(form.underlying), expiresOn: form.expiresOn, optionRight: form.optionRight, strike: Number(form.strike) }
    case 'FUTURE':
      return {
        assetClass: 'FUTURE', symbol: upper(form.symbol), priceSymbol: upper(form.priceSymbol), expiresOn: form.expiresOn,
        multiplier: Number(form.multiplier), ...margin,
      }
    case 'FORWARD':
      return { assetClass: 'FORWARD', underlying: upper(form.underlying), expiresOn: form.expiresOn, ...margin }
    default:
      return { assetClass: 'CFD', underlying: upper(form.underlying), ...margin }
  }
}

export default function Instruments() {
  const { data, error, loading, reload } = useLoad(listInstruments)
  const [selected, setSelected] = useState(null)
  const [detailError, setDetailError] = useState(null)

  const show = useCallback(async (symbol) => {
    setDetailError(null)
    try {
      setSelected(await getInstrument(symbol))
    } catch (err) {
      setDetailError(err.message)
    }
  }, [])

  return (
    <div className="page">
      <div className="page-head">
        <h1>Instruments</h1>
        <p className="page-lede">
          Everything that can be traded. Fetching a symbol&apos;s market data adds it here; options, futures, forwards and CFDs
          are added below. Options are priced with Black-Scholes, and every contract settles in cash.
        </p>
      </div>

      <ContractForm onCreated={(created) => { setSelected(created); reload() }} />
      {detailError && <p className="error-banner" role="alert">{detailError}</p>}
      {selected && <Detail {...selected} />}

      <Card title="All instruments">
        {loading && <p className="empty-state">Loading instruments…</p>}
        {error && <p className="error-banner">Could not load instruments: {error}</p>}
        {data?.instruments.length === 0 && <p className="empty-state">None yet. Fetch market data on the Paper Trading page to add the first.</p>}
        {data?.instruments.length > 0 && (
          <table className="data-table">
            <thead>
              <tr><th>Symbol</th><th>Name</th><th>Type</th><th>Expires</th><th>Status</th></tr>
            </thead>
            <tbody>
              {data.instruments.map((i) => (
                <tr key={i.symbol}>
                  <td><button type="button" className="link-button mono" onClick={() => show(i.symbol)}>{i.symbol}</button></td>
                  <td>{i.name}</td>
                  <td>{i.assetClass}</td>
                  <td>{i.expiresOn ?? '—'}</td>
                  <td><Badge status={i.status === 'ACTIVE' ? 'healthy' : 'low'}>{i.status}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  )
}

function Detail({ instrument, quote, notTradable }) {
  const { greeks } = quote
  return (
    <Card title={instrument.symbol} subtitle={instrument.name}>
      {notTradable && <p className="form-note">{notTradable}</p>}
      <div className="stat-grid">
        <StatTile label="Price" value={quote.price == null ? 'No price' : money(quote.price)} delta={quote.underlyingPrice != null ? `${instrument.underlying} at ${money(quote.underlyingPrice)}` : null} />
        {instrument.multiplier !== 1 && <StatTile label="Units per contract" value={number(instrument.multiplier)} />}
        {instrument.marginRate != null && <StatTile label="Margin" value={`${number(instrument.marginRate * 100)}%`} />}
        {quote.volatility != null && <StatTile label="Volatility" value={`${(quote.volatility * 100).toFixed(1)}%`} />}
        {greeks && Object.entries(greeks).map(([name, value]) => (
          <StatTile key={name} label={name[0].toUpperCase() + name.slice(1)} value={value.toFixed(4)} />
        ))}
      </div>
    </Card>
  )
}

function ContractForm({ onCreated }) {
  const [form, setForm] = useState(BLANK)
  const [state, setState] = useState({ busy: false, error: null })
  const field = (name) => ({ value: form[name], onChange: (e) => setForm((f) => ({ ...f, [name]: e.target.value })), required: true })
  const kind = form.assetClass

  async function submit(e) {
    e.preventDefault()
    setState({ busy: true, error: null })
    try {
      onCreated(await createInstrument(toTerms(form)))
      setState({ busy: false, error: null })
    } catch (err) {
      setState({ busy: false, error: err.message })
    }
  }

  return (
    <Card title="Add a contract">
      <form className="inline-form" onSubmit={submit} aria-label="Add a contract">
        <label>
          Type
          <select {...field('assetClass')}>
            <option value="OPTION">Option</option>
            <option value="FUTURE">Future</option>
            <option value="FORWARD">Forward</option>
            <option value="CFD">CFD</option>
          </select>
        </label>
        {kind === 'FUTURE' ? (
          <>
            <label>Symbol<input {...field('symbol')} placeholder="ESH27" maxLength={32} /></label>
            <label>Priced from<input {...field('priceSymbol')} placeholder="ES=F" maxLength={32} /></label>
            <label>Units per contract<input type="number" min="0.0001" step="any" {...field('multiplier')} /></label>
          </>
        ) : (
          <label>Underlying<input {...field('underlying')} placeholder="AAPL" maxLength={32} /></label>
        )}
        {kind === 'OPTION' && (
          <>
            <label>
              Right
              <select {...field('optionRight')}>
                <option value="CALL">Call</option>
                <option value="PUT">Put</option>
              </select>
            </label>
            <label>Strike ($)<input type="number" min="0.001" step="0.001" {...field('strike')} /></label>
          </>
        )}
        {kind !== 'CFD' && <label>Expires<input type="date" {...field('expiresOn')} /></label>}
        {kind !== 'OPTION' && <label>Margin (%)<input type="number" min="0.1" max="100" step="0.1" {...field('marginPct')} /></label>}
        <button type="submit" disabled={state.busy}>{state.busy ? 'Adding…' : 'Add contract'}</button>
      </form>
      {state.error && <p className="error-banner" role="alert">{state.error}</p>}
    </Card>
  )
}
