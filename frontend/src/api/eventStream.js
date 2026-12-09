import { BASE_URL, authHeaders } from './client.js'

/**
 * Subscribe to the backend's Server-Sent Events stream.
 *
 * A native `EventSource` cannot send headers, and the API requires its key on every /api
 * route, so this reads the same `text/event-stream` with `fetch`, parses the frames itself,
 * and reconnects with backoff when the connection drops.
 *
 * @param {string} path e.g. '/events/stream'
 * @param {object} handlers
 * @param {(topic: string, data: object) => void} handlers.onEvent
 * @param {(state: 'connecting'|'live'|'reconnecting') => void} [handlers.onStatus]
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.maxBackoffMs]
 * @returns {() => void} closes the stream for good
 */
export function openEventStream(path, { onEvent, onStatus = () => {} }, { fetchImpl = fetch, maxBackoffMs = 30_000 } = {}) {
  const controller = new AbortController()
  let closed = false
  let attempt = 0

  async function connect() {
    onStatus(attempt === 0 ? 'connecting' : 'reconnecting')
    try {
      const res = await fetchImpl(`${BASE_URL}${path}`, {
        headers: { ...authHeaders(false), Accept: 'text/event-stream' },
        signal: controller.signal,
      })
      if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`)

      attempt = 0
      onStatus('live')
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          dispatch(buffer.slice(0, boundary), onEvent)
          buffer = buffer.slice(boundary + 2)
        }
      }
    } catch {
      // Aborted, refused or dropped: all handled by the retry below.
    }
    if (closed) return
    attempt += 1
    const delay = Math.min(maxBackoffMs, 1000 * 2 ** Math.min(attempt - 1, 5))
    onStatus('reconnecting')
    setTimeout(() => {
      if (!closed) connect()
    }, delay)
  }

  connect()

  return () => {
    closed = true
    controller.abort()
  }
}

/** Parse one SSE frame and hand its JSON payload to `onEvent`. Comments (`: ping`) are skipped. */
export function dispatch(frame, onEvent) {
  let topic = 'message'
  const data = []
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) topic = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (data.length === 0) return
  try {
    onEvent(topic, JSON.parse(data.join('\n')))
  } catch {
    // A frame that is not JSON is not one of ours; ignore it rather than break the stream.
  }
}
