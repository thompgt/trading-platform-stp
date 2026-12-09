import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import OrderBlotter, { mergeOrder, ACCOUNT_ID } from './OrderBlotter.jsx'
import * as client from '../api/client.js'
import * as stream from '../api/eventStream.js'

vi.mock('../api/client.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, get: vi.fn(), post: vi.fn() }
})
vi.mock('../api/eventStream.js', () => ({ openEventStream: vi.fn(() => () => {}) }))

const order = (overrides = {}) => ({
  id: 'o-1',
  clientOrderId: 'T-1',
  accountId: ACCOUNT_ID,
  symbol: 'AAPL',
  side: 'BUY',
  orderType: 'LIMIT',
  quantity: 100,
  limitPrice: 150,
  filledQuantity: 0,
  status: 'WORKING',
  version: 3,
  ...overrides,
})

describe('OrderBlotter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stream.openEventStream.mockImplementation(() => () => {})
  })

  it('shows the orders the API returns, and nothing it did not', async () => {
    client.get.mockResolvedValue({ orders: [order()] })
    render(<OrderBlotter />)

    expect(await screen.findByText('T-1')).toBeInTheDocument()
    expect(screen.getAllByRole('row')).toHaveLength(2) // header + one order
  })

  it('says so when there are no orders, instead of showing sample ones', async () => {
    client.get.mockResolvedValue({ orders: [] })
    render(<OrderBlotter />)
    expect(await screen.findByText(/No orders yet/)).toBeInTheDocument()
  })

  it('reports a failed load as an error', async () => {
    client.get.mockRejectedValue(new client.ApiError('Orders need Postgres', 503))
    render(<OrderBlotter />)
    expect(await screen.findByText(/Could not load orders: Orders need Postgres/)).toBeInTheDocument()
  })

  it('applies live order events for this account from the stream', async () => {
    client.get.mockResolvedValue({ orders: [order()] })
    let push
    stream.openEventStream.mockImplementation((_path, { onEvent, onStatus }) => {
      push = onEvent
      onStatus('live')
      return () => {}
    })
    render(<OrderBlotter />)
    await screen.findByText('T-1')

    push('orders.events', { payload: { order: order({ status: 'REJECTED', version: 4 }) } })
    push('orders.events', { payload: { order: order({ id: 'other', accountId: 'SOMEONE-ELSE' }) } })

    expect(await screen.findByText('REJECTED')).toBeInTheDocument()
    expect(screen.getAllByRole('row')).toHaveLength(2)
    expect(screen.getByText('Live')).toBeInTheDocument()
  })

  it('shows every risk reason when the ticket is rejected, and keeps the rejected order', async () => {
    client.get.mockImplementation(async (path) =>
      path.endsWith('/events') ? { events: [{ sequence: 1, toStatus: 'REJECTED', actor: 'pre-trade-risk', occurredAt: '2026-01-02T00:00:00Z' }] } : { orders: [] },
    )
    client.post.mockRejectedValue(
      new client.ApiError('Insufficient buying power', 422, {
        order: order({ status: 'REJECTED' }),
        risk: { reasons: ['Insufficient buying power', 'exceeds concentration limit'] },
      }),
    )
    render(<OrderBlotter />)
    const ticket = await screen.findByRole('form', { name: 'Order ticket' })

    await userEvent.type(within(ticket).getByLabelText(/Limit price/), '150')
    await userEvent.click(within(ticket).getByRole('button', { name: 'Submit order' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Insufficient buying power')
    expect(alert).toHaveTextContent('exceeds concentration limit')
    // In the table row and in the lifecycle panel the ticket opened for it.
    expect((await screen.findAllByText('REJECTED')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByRole('row')).toHaveLength(2)
    expect(client.post).toHaveBeenCalledWith('/orders', expect.objectContaining({ accountId: ACCOUNT_ID, limitPrice: 150 }))
  })
})

describe('mergeOrder', () => {
  it('adds new orders first and never lets an older version overwrite a newer one', () => {
    const list = [order({ version: 5, status: 'FILLED' })]
    expect(mergeOrder(list, order({ id: 'o-2' }))[0].id).toBe('o-2')
    expect(mergeOrder(list, order({ version: 4, status: 'WORKING' }))[0].status).toBe('FILLED')
    expect(mergeOrder(list, order({ version: 6, status: 'ALLOCATED' }))[0].status).toBe('ALLOCATED')
  })
})

describe('OrderBlotter reconnects', () => {
  it('reloads the list each time the stream goes live, keeping the server order', async () => {
    let status
    stream.openEventStream.mockImplementation((_path, { onStatus }) => {
      status = onStatus
      return () => {}
    })
    client.get
      .mockResolvedValueOnce({ orders: [order({ id: 'a', clientOrderId: 'A' })] })
      .mockResolvedValueOnce({ orders: [order({ id: 'b', clientOrderId: 'B' }), order({ id: 'a', clientOrderId: 'A' })] })
    render(<OrderBlotter />)
    await screen.findByText('A')

    status('live')

    await screen.findByText('B')
    const rows = screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent)
    expect(rows).toEqual(['B', 'A'])
  })
})
