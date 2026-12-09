import { Router } from 'express'

/**
 * `GET /api/events/stream`: platform events as Server-Sent Events.
 *
 * Mounted behind the API-key check like every other /api route. Browsers cannot put a
 * header on a native `EventSource`, so the SPA reads this stream with `fetch` instead (see
 * frontend/src/api/eventStream.js) and sends its key the same way it does everywhere else.
 *
 * @param {object} deps
 * @param {import('../events/streamHub.js').StreamHub|null} deps.hub
 */
export function eventsRouter({ hub = null } = {}) {
  const router = Router()

  router.get('/stream', async (req, res, next) => {
    if (!hub) {
      return res.status(503).json({ error: 'The event stream is not configured', kind: 'unavailable' })
    }
    try {
      await hub.start()
    } catch (err) {
      return next(err)
    }

    res.status(200)
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Stops a buffering reverse proxy (nginx) holding events back.
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()
    res.write(`event: connected\ndata: ${JSON.stringify({ time: new Date().toISOString() })}\n\n`)

    const remove = hub.add(res)
    req.on('close', remove)
  })

  return router
}
