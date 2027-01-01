import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import * as backend from '../api/backend.js'
import AgentActivity from './AgentActivity.jsx'
import Dashboard from './Dashboard.jsx'
import Instruments, { toTerms } from './Instruments.jsx'
import Portfolio from './Portfolio.jsx'

vi.mock('../api/backend.js')

const pnl = { total: 120.5, realised: 100, unrealised: 30, dividends: 0, fees: 9.5 }
const account = {
  account: { id: 'PAPER-001', name: 'Paper', settlementDays: 0 }, equity: 1_000_120.5, cash: 900_000, settledCash: 900_000,
  buyingPower: 850_000, margin: 0, pnl, dayPnl: { since: '2026-01-05', ...pnl, total: -20 },
  positions: [{ symbol: 'AAPL', name: 'Apple Inc.', assetClass: 'EQUITY', quantity: 100, multiplier: 1, price: 151, cost: 15_000, marketValue: 15_100, unrealised: 100, margin: 0 }],
}
const day = (date, portfolioPct, benchmarkPct) => ({ date, equity: 1000, netDeposits: 1000, portfolioPct, benchmarkPct })

beforeEach(() => {
  vi.resetAllMocks()
  backend.getAccount.mockResolvedValue(account)
  backend.getPerformance.mockResolvedValue({
    timeWeighted: { pct: 1.5, annualisedPct: null }, moneyWeighted: { pct: 1.2, annualisedPct: null }, benchmark: { symbol: 'SPY', pct: 2 },
    series: [day('2026-01-05', 0, 0), day('2026-01-06', 1, null), day('2026-01-07', 1.5, 2)],
  })
  backend.getTransfers.mockResolvedValue({ transfers: [] })
  backend.getLots.mockResolvedValue({ lots: [] })
  backend.getGains.mockResolvedValue({ sales: [], shortTerm: 0, longTerm: 0, washSaleDisallowed: 0, contracts: 0 })
  backend.getCorporateActions.mockResolvedValue({ corporateActions: [] })
  backend.getReconciliations.mockResolvedValue({ reconciliations: [{ date: '2026-01-05', reconciled: false, checks: [{ name: 'SETTLED_CASH', passed: false }] }] })
  backend.listOrders.mockResolvedValue({ orders: [], total: 2 })
  backend.getBreaks.mockResolvedValue({ breaks: [{ id: 'b', status: 'PENDING_APPROVAL', breakType: 'LEDGER_BREAK', reportedAt: '2026-01-05T00:00:00Z' }] })
  backend.getDailyRuns.mockResolvedValue({ runs: [{ date: '2026-01-05', status: 'FAILED', result: { error: 'No price for AAPL' } }] })
})

describe('Portfolio', () => {
  it('shows what the account is worth, its P&L by source, and returns against the benchmark', async () => {
    render(<Portfolio />)
    expect(await screen.findByText('$1,000,120.50')).toBeInTheDocument()
    const today = screen.getByRole('row', { name: /^Today/ })
    expect(within(today).getByText('-$20.00')).toHaveClass('value-neg')
    expect(await screen.findByText('0.50% behind')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Portfolio against SPY over time' })).toBeInTheDocument()
    expect(await screen.findByText('settled cash')).toBeInTheDocument()
  })

  it('says why when it cannot load, and invents nothing', async () => {
    backend.getAccount.mockRejectedValue(new Error('Accounts need Postgres'))
    render(<Portfolio />)
    expect(await screen.findByText(/Accounts need Postgres/)).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('reuses the reference when a deposit is tried again, so the money moves once', async () => {
    backend.moveCash.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue({})
    render(<Portfolio />)
    const form = await screen.findByRole('form', { name: 'Move cash' })
    await userEvent.type(within(form).getByLabelText(/Amount/), '50')
    await userEvent.click(within(form).getByRole('button', { name: 'Deposit' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('connection lost')
    await userEvent.click(within(form).getByRole('button', { name: 'Deposit' }))
    await vi.waitFor(() => expect(backend.moveCash).toHaveBeenCalledTimes(2))
    const [[, first], [, second]] = backend.moveCash.mock.calls
    expect(first).toMatchObject({ direction: 'DEPOSIT', amount: 50 })
    expect(second.reference).toBe(first.reference)
  })

  it('changes when trades settle', async () => {
    backend.setSettlementDays.mockResolvedValue({})
    render(<Portfolio />)
    await userEvent.selectOptions(await screen.findByLabelText('Trades settle'), '1')
    expect(backend.setSettlementDays).toHaveBeenCalledWith('PAPER-001', 1)
  })
})

describe('Dashboard', () => {
  const show = () => render(<MemoryRouter><Dashboard /></MemoryRouter>)

  it('counts open orders and breaks, and shows why the daily close failed', async () => {
    show()
    expect(await screen.findByText('No price for AAPL')).toBeInTheDocument()
    expect(screen.getByText('Open orders').nextSibling).toHaveTextContent('4') // two open states, two each
    expect(screen.getByText('ledger break')).toBeInTheDocument()
    expect(screen.getByText('AAPL')).toBeInTheDocument()
  })

  it('says when a daily close could not record the day', async () => {
    const result = { refreshed: ['AAPL'], notRefreshed: [], dataIssues: [], unreconciled: [] }
    const skipped = (kept) => ({ ...result, snapshotsSkipped: [{ accountId: 'PAPER-001', reason: 'the account has changed since that day', kept }] })
    backend.getDailyRuns.mockResolvedValue({ runs: [
      { date: '2026-01-07', status: 'COMPLETED', result: skipped(true) },
      { date: '2026-01-06', status: 'COMPLETED', result: skipped(false) },
      { date: '2026-01-05', status: 'COMPLETED', result },
    ] })
    show()
    expect(await screen.findByText(/PAPER-001 keeps its earlier snapshot: the account has changed since that day/)).toBeInTheDocument()
    expect(screen.getByText(/PAPER-001 not recorded: the account has changed since that day/)).toBeInTheDocument()
    expect(screen.getByText('1 symbols refreshed')).toBeInTheDocument()
  })

  it('runs the daily close on request', async () => {
    backend.runDailyClose.mockResolvedValue({})
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Run now' }))
    expect(backend.runDailyClose).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(backend.getAccount).toHaveBeenCalledTimes(2))
  })
})

describe('Instruments', () => {
  it('sends only the terms a contract has', () => {
    const form = { underlying: ' aapl ', symbol: 'esh27', priceSymbol: 'es=f', expiresOn: '2027-03-19', optionRight: 'PUT', strike: '150', multiplier: '50', marginPct: '10' }
    expect(toTerms({ ...form, assetClass: 'OPTION' })).toEqual({ assetClass: 'OPTION', underlying: 'AAPL', expiresOn: '2027-03-19', optionRight: 'PUT', strike: 150 })
    expect(toTerms({ ...form, assetClass: 'FUTURE' })).toEqual({ assetClass: 'FUTURE', symbol: 'ESH27', priceSymbol: 'ES=F', expiresOn: '2027-03-19', multiplier: 50, marginRate: 0.1 })
    expect(toTerms({ ...form, assetClass: 'CFD' })).toEqual({ assetClass: 'CFD', underlying: 'AAPL', marginRate: 0.1 })
  })

  it('shows an option\'s price and Greeks when it is picked', async () => {
    const instrument = { symbol: 'AAPL270115C00150000', name: 'AAPL call', assetClass: 'OPTION', underlying: 'AAPL', multiplier: 100, expiresOn: '2027-01-15', status: 'ACTIVE', marginRate: null }
    backend.listInstruments.mockResolvedValue({ instruments: [instrument] })
    backend.getInstrument.mockResolvedValue({ instrument, quote: { price: 5.25, underlyingPrice: 150, volatility: 0.25, greeks: { delta: 0.55 } }, notTradable: null })
    render(<Instruments />)
    await userEvent.click(await screen.findByRole('button', { name: instrument.symbol }))
    expect(await screen.findByText('$5.25')).toBeInTheDocument()
    expect(screen.getByText('0.5500')).toBeInTheDocument()
  })
})

describe('AgentActivity', () => {
  it('shows the questions put to the model and its answers', async () => {
    backend.getAiInteractions.mockResolvedValue({
      interactions: [{ id: '1', at: '2026-01-05T00:00:00Z', agent: 'copilot', outcome: 'SUCCESS', model: 'm', inputTokens: 10, outputTokens: 5, latencyMs: 1200, messages: [{ role: 'user', content: 'Why?' }, { role: 'assistant', content: 'Because.' }] }],
    })
    render(<AgentActivity />)
    expect(await screen.findByText('Because.')).toBeInTheDocument()
    expect(screen.getByText('Why?')).toBeInTheDocument()
  })
})
