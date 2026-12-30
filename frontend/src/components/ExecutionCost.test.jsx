import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import ExecutionCost from './ExecutionCost.jsx'
import { getOrderCost } from '../api/backend.js'

vi.mock('../api/backend.js', () => ({ getOrderCost: vi.fn() }))

const cost = (overrides = {}) => ({
  orderId: 'o-1', symbol: 'AAPL', side: 'BUY', quantity: 400, avgPrice: 100.5, arrivalPrice: 100, arrivalCostBps: 50,
  quotedQuantity: 400, avgMid: 100.25, midCostBps: 24.94, vwapQuantity: 400, avgVwap: 101, vwapCostBps: -49.5, quoteSource: 'synthetic', ...overrides,
})
const row = (name) => within(screen.getByRole('row', { name })).getAllByRole('cell').slice(1).map((c) => c.textContent)

describe('ExecutionCost', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.useRealTimers())

  it('shows the cost against each benchmark, signed, and says the quotes are synthetic', async () => {
    getOrderCost.mockResolvedValue({ cost: cost(), pending: false })
    render(<ExecutionCost orderId="o-1" filledQuantity={400} />)
    expect(await screen.findByText('Synthetic quotes')).toBeInTheDocument()
    expect(row(/^Arrival price/)).toEqual(['$100.00', '+50.00 bps'])
    expect(row(/^Midpoint/)).toEqual(['$100.25', '+24.94 bps'])
    expect(row(/^VWAP/)).toEqual(['$101.00', '-49.50 bps'])
    expect(screen.queryByText(/covers/)).not.toBeInTheDocument()
  })

  it('leaves out what it cannot measure, and says how much of the order a figure covers', async () => {
    getOrderCost.mockResolvedValue({ cost: cost({ quotedQuantity: 100, vwapQuantity: 0, avgVwap: null, vwapCostBps: null }), pending: false })
    render(<ExecutionCost orderId="o-1" filledQuantity={400} />)
    expect(await screen.findByText(/covers 100 of 400/)).toBeInTheDocument()
    expect(row(/^VWAP/)).toEqual(['—', '—'])
  })

  it('looks again while fills are on their way, then stops', async () => {
    vi.useFakeTimers()
    getOrderCost.mockResolvedValueOnce({ cost: null, pending: true }).mockResolvedValue({ cost: cost(), pending: false })
    render(<ExecutionCost orderId="o-1" filledQuantity={400} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByText(/still on their way/)).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(2000))
    expect(screen.getByRole('table')).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    expect(getOrderCost).toHaveBeenCalledTimes(2)
  })

  it('loads again when more of the order fills, and reports a failure', async () => {
    getOrderCost.mockResolvedValueOnce({ cost: cost(), pending: false }).mockRejectedValueOnce(new Error('Trading costs are unavailable'))
    const { rerender } = render(<ExecutionCost orderId="o-1" filledQuantity={400} />)
    await screen.findByRole('table')
    rerender(<ExecutionCost orderId="o-1" filledQuantity={500} />)
    expect(await screen.findByText(/Could not load costs: Trading costs are unavailable/)).toBeInTheDocument()
  })
})
