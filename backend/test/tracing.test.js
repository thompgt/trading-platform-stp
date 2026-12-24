import { describe, it, expect, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { startTracing, traceCarrier, withChildSpan, withSpan } from '../src/tracing.js'
import { loadConfig } from '../src/config.js'

describe('tracing', () => {
  it('is a no-op until it is started', async () => {
    expect(await withSpan('x', {}, async () => traceCarrier())).toEqual({})
  })

  it('sends spans, errors included, to the configured endpoint and flushes on stop', async () => {
    const received = []
    const collector = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      received.push({ url: req.url, body, auth: req.headers.authorization })
      res.setHeader('content-type', 'application/json')
      res.end('{}')
    }).listen(0, '127.0.0.1')
    await once(collector, 'listening')
    vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'Authorization=Basic%20abc')
    const stop = startTracing({ endpoint: `http://127.0.0.1:${collector.address().port}/` })
    try {
      await expect(withSpan('settle fill', {}, async () => { throw new Error('no cash') })).rejects.toThrow('no cash')
      expect(await withChildSpan('alone', {}, async () => traceCarrier())).toEqual({}) // no trace to join
      await stop()
    } finally {
      collector.close()
      vi.unstubAllEnvs()
    }
    expect(received.map((r) => r.url)).toEqual(['/v1/traces'])
    expect(received[0].auth).toBe('Basic abc')
    expect(received[0].body).toContain('settle fill')
    expect(received[0].body).toContain('no cash')
    expect(received[0].body).not.toContain('alone')
  })

  it('refuses an endpoint that is not an http URL', () => {
    expect(loadConfig({}).otlpEndpoint).toBeNull()
    for (const bad of ['localhost:4318', 'ftp://x']) {
      expect(() => loadConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: bad })).toThrow(/OTEL_EXPORTER_OTLP_ENDPOINT/)
    }
  })
})
