import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RestrictedList from './RestrictedList.jsx'
import * as backend from '../api/backend.js'

vi.mock('../api/backend.js', () => ({ getRestrictions: vi.fn(), restrictSymbol: vi.fn(), liftRestriction: vi.fn() }))

const tsla = { symbol: 'TSLA', reason: 'too volatile', restrictedAt: '2026-01-05T15:00:00Z' }

describe('RestrictedList', () => {
  beforeEach(() => vi.clearAllMocks())

  it('adds a symbol and shows it', async () => {
    backend.getRestrictions.mockResolvedValueOnce({ restrictions: [] }).mockResolvedValue({ restrictions: [tsla] })
    backend.restrictSymbol.mockResolvedValue({ restriction: tsla })
    render(<RestrictedList />)
    expect(await screen.findByText('No symbol is restricted.')).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText('Symbol to restrict'), 'TSLA')
    await userEvent.type(screen.getByLabelText('Why'), 'too volatile')
    await userEvent.click(screen.getByRole('button', { name: 'Restrict' }))
    expect(backend.restrictSymbol).toHaveBeenCalledWith('TSLA', 'too volatile')
    expect(await screen.findByText('TSLA')).toBeInTheDocument()
    expect(screen.getByLabelText('Why')).toHaveValue('')
  })

  it('lifts a restriction, and says when that fails', async () => {
    backend.getRestrictions.mockResolvedValue({ restrictions: [tsla] })
    backend.liftRestriction.mockRejectedValue(new Error('Backend unreachable'))
    render(<RestrictedList />)
    await userEvent.click(await screen.findByRole('button', { name: 'Lift the restriction on TSLA' }))
    expect(backend.liftRestriction).toHaveBeenCalledWith('TSLA')
    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    expect(screen.getByText('TSLA')).toBeInTheDocument()
  })
})
