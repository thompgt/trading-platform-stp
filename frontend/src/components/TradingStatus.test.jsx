import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import TradingStatus from './TradingStatus.jsx'
import * as backend from '../api/backend.js'

vi.mock('../api/backend.js', () => ({ getTradingStatus: vi.fn(), haltTrading: vi.fn(), resumeTrading: vi.fn() }))

const halt = { reason: 'bad prices', haltedAt: '2026-01-05T15:00:00Z', cancelledOrders: 2 }

describe('TradingStatus', () => {
  beforeEach(() => vi.clearAllMocks())

  it('says when waiting orders can fill if the market is closed', async () => {
    backend.getTradingStatus.mockResolvedValue({ halt: null, marketOpen: false, nextOpen: '2026-01-12T14:30:00Z' })
    render(<TradingStatus />)
    expect(await screen.findByText(/closed. Stock orders wait/)).toBeInTheDocument()
  })

  it('stops trading only after a second step with a reason', async () => {
    backend.getTradingStatus.mockResolvedValueOnce({ halt: null, marketOpen: true }).mockResolvedValue({ halt, marketOpen: true })
    backend.haltTrading.mockResolvedValue({ halt })
    const onChanged = vi.fn()
    render(<TradingStatus onChanged={onChanged} />)

    await userEvent.click(await screen.findByRole('button', { name: /Stop all trading/ }))
    expect(backend.haltTrading).not.toHaveBeenCalled()
    await userEvent.type(screen.getByLabelText('Reason'), 'bad prices')
    await userEvent.click(screen.getByRole('button', { name: /Cancel every order and stop/ }))

    expect(backend.haltTrading).toHaveBeenCalledWith('bad prices')
    expect(await screen.findByRole('alert')).toHaveTextContent('All trading is stopped: bad prices')
    expect(onChanged).toHaveBeenCalled()
  })

  it('resumes trading', async () => {
    backend.getTradingStatus.mockResolvedValueOnce({ halt, marketOpen: true }).mockResolvedValue({ halt: null, marketOpen: true })
    backend.resumeTrading.mockResolvedValue({ halt })
    render(<TradingStatus />)
    await userEvent.click(await screen.findByRole('button', { name: 'Resume trading' }))
    expect(await screen.findByText(/market is open/)).toBeInTheDocument()
  })

  it('shows a failure instead of pretending trading stopped', async () => {
    backend.getTradingStatus.mockResolvedValue({ halt: null, marketOpen: true })
    backend.haltTrading.mockRejectedValue(new Error('Backend unreachable'))
    render(<TradingStatus />)
    await userEvent.click(await screen.findByRole('button', { name: /Stop all trading/ }))
    await userEvent.type(screen.getByLabelText('Reason'), 'x')
    await userEvent.click(screen.getByRole('button', { name: /Cancel every order and stop/ }))
    expect(await screen.findByText('Backend unreachable')).toBeInTheDocument()
  })
})
