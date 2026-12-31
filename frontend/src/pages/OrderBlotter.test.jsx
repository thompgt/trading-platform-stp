import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import OrderBlotter, { mergeOrder, ACCOUNT_ID } from './OrderBlotter.jsx'
import * as client from '../api/client.js'
import * as stream from '../api/eventStream.js'

vi.mock('../api/client.js', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, get: vi.fn(), post: vi.fn(), patch: vi.fn(), download: vi.fn() }
})
// Has its own tests, and would take the answers queued here for the order list.
vi.mock('../components/TradingStatus.jsx', () => ({ default: () => null }))
vi.mock('../components/RestrictedList.jsx', () => ({ default: () => null }))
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

describe('changing an order', () => {
  const open = (overrides, name = 'T-1') => {
    client.get.mockImplementation(async (path) => (path.endsWith('/events') ? { events: [] } : { orders: [order(overrides)] }))
    render(<OrderBlotter />)
    return screen.findByText(name).then((cell) => userEvent.click(cell))
  }
  beforeEach(() => vi.clearAllMocks())

  it('cancels, and offers nothing more once the order is closed', async () => {
    client.post.mockResolvedValue({ order: order({ status: 'CANCELLED', version: 4 }) })
    await open()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel order' }))
    expect(client.post).toHaveBeenCalledWith('/orders/o-1/cancel', {})
    expect(await screen.findByText('CANCELLED')).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'Change order' })).not.toBeInTheDocument()
  })

  it('amends with the version on screen, and shows why a change was refused', async () => {
    client.patch.mockRejectedValue(new client.ApiError('no', 422, { risk: { reasons: ['Limit $900 is too far', 'Insufficient buying power'] } }))
    await open()
    const form = screen.getByRole('form', { name: 'Change order' })
    expect(within(form).getByRole('button', { name: 'Amend order' })).toBeDisabled()
    const limit = within(form).getByLabelText(/Limit price/)
    await userEvent.clear(limit)
    await userEvent.type(limit, '900')
    await userEvent.click(within(form).getByRole('button', { name: 'Amend order' }))
    expect(client.patch).toHaveBeenCalledWith('/orders/o-1', { quantity: 100, limitPrice: 900, version: 3 })
    expect(await screen.findByRole('alert')).toHaveTextContent('Limit $900 is too far; Insufficient buying power')
  })

  it('does not offer to change a finished order', async () => {
    await open({ status: 'SETTLED' })
    expect(screen.queryByRole('form', { name: 'Change order' })).not.toBeInTheDocument()
  })

  it('shows what an order cost once some of it has filled', async () => {
    await open()
    expect(screen.queryByText('Execution cost')).not.toBeInTheDocument()
    await open({ clientOrderId: 'T-2', status: 'SETTLED', filledQuantity: 100 }, 'T-2')
    expect(await screen.findByText('Execution cost')).toBeInTheDocument()
    expect(client.get).toHaveBeenCalledWith('/orders/o-1/cost')
  })

  it('sells the lots that were ticked', async () => {
    client.get.mockImplementation(async (path) => (path.includes('/lots') ? { lots: [{ id: 'lot-1', remaining: 5, openedOn: '2026-01-05', cost: 50 }] } : { orders: [], events: [] }))
    client.post.mockResolvedValue({ order: order({ side: 'SELL' }) })
    render(<OrderBlotter />)
    const ticket = await screen.findByRole('form', { name: 'Order ticket' })
    await userEvent.selectOptions(within(ticket).getByLabelText('Side'), 'SELL')
    await userEvent.selectOptions(within(ticket).getByLabelText('Type'), 'MARKET')
    await userEvent.click(screen.getByRole('button', { name: 'Choose tax lots' }))
    await userEvent.click(await screen.findByRole('checkbox'))
    await userEvent.click(within(ticket).getByRole('button', { name: 'Submit order' }))
    expect(client.post).toHaveBeenCalledWith('/orders', expect.objectContaining({ lotIds: ['lot-1'], timeInForce: 'DAY' }))
  })
})

describe('previewing an order', () => {
  const preview = (overrides = {}) => ({
    decision: 'ACCEPT', reasons: [], warnings: [], marketOpen: true, nextOpen: null,
    estimate: {
      marketPrice: 150, price: 150.2, marketable: true, value: 15_020, spreadAndImpact: 20, commission: 1, regulatoryFees: 0,
      buyingPower: 1_000_000, buyingPowerHeld: 15_021, positionBefore: 0, positionAfter: 100, concentrationAfter: 0.015,
    },
    ...overrides,
  })
  const ticket = async () => {
    client.get.mockResolvedValue({ orders: [] })
    render(<OrderBlotter />)
    const form = await screen.findByRole('form', { name: 'Order ticket' })
    await userEvent.selectOptions(within(form).getByLabelText('Type'), 'MARKET')
    return form
  }
  const press = (form, name) => userEvent.click(within(form).getByRole('button', { name }))
  beforeEach(() => vi.clearAllMocks())

  it('shows the figures without sending anything, and drops them when the ticket changes', async () => {
    client.post.mockResolvedValue(preview())
    const form = await ticket()
    await press(form, 'Preview')
    expect(await screen.findByText('This order would be accepted.')).toBeInTheDocument()
    expect(screen.getByText('$15,020.00')).toBeInTheDocument()
    expect(client.post.mock.calls).toEqual([['/orders/preview', expect.objectContaining({ symbol: 'AAPL', quantity: 100 })]])
    expect(client.post.mock.calls[0][1]).not.toHaveProperty('clientOrderId')
    await userEvent.type(within(form).getByLabelText('Quantity'), '0')
    expect(screen.queryByText('This order would be accepted.')).not.toBeInTheDocument()
  })

  it('lists every reason and warning, and works with no figures', async () => {
    client.post.mockResolvedValue(preview({ decision: 'REJECT', reasons: ['Too big', 'Restricted'], warnings: ['Looks like a duplicate'], estimate: null }))
    await press(await ticket(), 'Preview')
    const status = await screen.findByRole('status')
    for (const text of ['would be refused', 'Too big', 'Restricted', 'Looks like a duplicate']) expect(status).toHaveTextContent(text)
  })

  it('ignores an answer about terms that have changed since', async () => {
    let answer
    client.post.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const form = await ticket()
    await press(form, 'Preview')
    await userEvent.type(within(form).getByLabelText('Quantity'), '0')
    await act(async () => answer(preview()))
    expect(screen.queryByText('This order would be accepted.')).not.toBeInTheDocument()
  })

  it('does not ask about an incomplete ticket', async () => {
    const form = await ticket()
    await userEvent.clear(within(form).getByLabelText('Quantity'))
    await press(form, 'Preview')
    expect(client.post).not.toHaveBeenCalled()
  })

  it('sends a likely duplicate only after a second click', async () => {
    client.post
      .mockRejectedValueOnce(new client.ApiError('looks like a duplicate', 409, { kind: 'possible_duplicate', duplicateOf: { clientOrderId: 'T-9' } }))
      .mockResolvedValue({ order: order() })
    const form = await ticket()
    await press(form, 'Submit order')
    expect(await screen.findByRole('alert')).toHaveTextContent('Not sent: you sent the same order, T-9')
    expect(client.post.mock.calls[0][1]).not.toHaveProperty('allowDuplicate')
    await userEvent.click(screen.getByRole('button', { name: 'Send it anyway' }))
    expect(client.post).toHaveBeenLastCalledWith('/orders', expect.objectContaining({ allowDuplicate: true }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })
})

describe('finding orders', () => {
  const lastList = () => client.get.mock.calls.map(([path]) => path).findLast((path) => path.startsWith('/orders?'))
  const query = () => Object.fromEntries(new URLSearchParams(lastList().split('?')[1]))
  beforeEach(() => vi.clearAllMocks())

  it('filters, says when nothing matches, and exports with the same filters', async () => {
    client.get.mockImplementation(async (path) => (path.includes('symbol=MSFT') ? { orders: [], total: 0 } : { orders: [order()], total: 1 }))
    render(<OrderBlotter />)
    await screen.findByText('T-1')
    expect(query()).toEqual({ accountId: ACCOUNT_ID, limit: '50', offset: '0' })
    const form = screen.getByRole('form', { name: 'Filter orders' })
    await userEvent.type(within(form).getByLabelText('Symbol'), 'msft')
    await userEvent.selectOptions(within(form).getByLabelText('Status'), 'SETTLED')
    await userEvent.click(within(form).getByRole('button', { name: 'Apply filters' }))
    expect(await screen.findByText('No orders match these filters.')).toBeInTheDocument()
    expect(query()).toMatchObject({ symbol: 'MSFT', status: 'SETTLED' })

    client.download.mockRejectedValue(new Error('narrow the dates'))
    await userEvent.click(within(form).getByRole('button', { name: 'Export CSV' }))
    expect(client.download).toHaveBeenCalledWith(`/orders/export.csv?accountId=${ACCOUNT_ID}&symbol=MSFT&status=SETTLED`, 'orders.csv')
    expect(await screen.findByRole('alert')).toHaveTextContent('narrow the dates')

    await userEvent.click(within(form).getByRole('button', { name: 'Clear' }))
    expect(await screen.findByText('T-1')).toBeInTheDocument()
  })

  it('pages, and does not let live events from other pages in', async () => {
    let push
    stream.openEventStream.mockImplementation((_path, { onEvent }) => {
      push = onEvent
      return () => {}
    })
    client.get.mockImplementation(async (path) => (path.includes('offset=50') ? { orders: [order({ id: 'old', clientOrderId: 'OLD' })], total: 51 } : { orders: [order()], total: 51 }))
    render(<OrderBlotter />)
    expect(await screen.findByText('1–50 of 51')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Newer' })).toBeDisabled()
    await userEvent.click(screen.getByText('T-1'))
    await userEvent.click(screen.getByRole('button', { name: 'Older' }))
    expect(await screen.findByText('OLD')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled()
    expect(stream.openEventStream).toHaveBeenCalledTimes(1)
    // Selected on the first page, and no longer listed on this one.
    expect(screen.getByRole('button', { name: 'Cancel order' })).toBeInTheDocument()
    act(() => push('orders.events', { payload: { order: order({ status: 'SETTLED', filledQuantity: 100, version: 9 }) } }))
    expect(screen.queryByRole('button', { name: 'Cancel order' })).not.toBeInTheDocument()

    const before = client.get.mock.calls.length
    act(() => push('orders.events', { payload: { order: order({ id: 'new', clientOrderId: 'NEW' }) } }))
    act(() => push('orders.events', { payload: { order: order({ id: 'old', clientOrderId: 'OLD', status: 'CANCELLED', version: 9 }) } }))
    expect(screen.queryByText('NEW')).not.toBeInTheDocument()
    expect(screen.getByText('CANCELLED')).toBeInTheDocument()
    await waitFor(() => expect(client.get.mock.calls.length).toBe(before + 1), { timeout: 2000 })
  })
})

describe('mergeOrder', () => {
  it('puts an order that was not shown where its age belongs', () => {
    const at = (id, createdAt) => order({ id, createdAt })
    const list = [at('c', '2026-01-03'), at('a', '2026-01-01')]
    expect(mergeOrder(list, at('b', '2026-01-02')).map((o) => o.id)).toEqual(['c', 'b', 'a'])
    expect(mergeOrder(list, at('z', '2025-01-01')).map((o) => o.id)).toEqual(['c', 'a', 'z'])
  })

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
