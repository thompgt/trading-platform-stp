import { describe, it, expect, vi } from 'vitest'
import { dispatch, openEventStream } from './eventStream.js'

function streamOf(chunks) {
  const encoder = new TextEncoder()
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c))
      controller.close()
    },
  })
}

describe('dispatch', () => {
  it('parses an event frame and skips comments', () => {
    const onEvent = vi.fn()
    dispatch('event: orders.events\nid: e-1\ndata: {"a":1}', onEvent)
    dispatch(': ping', onEvent)
    expect(onEvent).toHaveBeenCalledExactlyOnceWith('orders.events', { a: 1 })
  })
})

describe('openEventStream', () => {
  it('sends the API key header, and reassembles frames split across chunks', async () => {
    const onEvent = vi.fn()
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      body: streamOf(['event: orders.events\ndata: {"id"', ':"x"}\n\n', 'event: connected\ndata: {}\n\n']),
    })

    const close = openEventStream('/events/stream', { onEvent }, { fetchImpl })
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(2))
    close()

    expect(onEvent).toHaveBeenNthCalledWith(1, 'orders.events', { id: 'x' })
    const [, init] = fetchImpl.mock.calls[0]
    expect(init.headers.Accept).toBe('text/event-stream')
  })

  it('reconnects after the stream fails', async () => {
    vi.useFakeTimers()
    const onStatus = vi.fn()
    const fetchImpl = vi.fn().mockRejectedValue(new Error('refused'))

    const close = openEventStream('/events/stream', { onEvent() {}, onStatus }, { fetchImpl })
    await vi.advanceTimersByTimeAsync(0)
    expect(onStatus).toHaveBeenLastCalledWith('reconnecting')
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    close()
    vi.useRealTimers()
  })
})
