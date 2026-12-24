/**
 * Distributed tracing with OpenTelemetry: one trace per order, from the request that placed it
 * through every fill to settlement, although those run in different transactions and wake each
 * other through the event bus.
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set, and it then sends spans only to that address.
 * Off, the OpenTelemetry API is a no-op, so nothing here needs an "is tracing on" check.
 *
 * Spans are created by hand rather than by auto-instrumentation: the link that matters, across
 * the outbox, has to be made by hand anyway, and patching ES modules needs a loader hook.
 */
import { context, propagation, trace, SpanKind, SpanStatusCode, ROOT_CONTEXT } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { routeLabel } from './metrics/httpMetrics.js'

const tracer = () => trace.getTracer('stp-backend')

/**
 * Turn tracing on for this process.
 * @param {object} options
 * @param {string} [options.endpoint] OTLP/HTTP base URL, e.g. http://localhost:4318
 * @param {object} [options.processor] span processor, injected by tests in place of the exporter
 * @returns {() => Promise<void>} flushes what is buffered and turns tracing off
 */
export function startTracing({ endpoint, processor }) {
  const url = endpoint && `${endpoint.replace(/\/+$/, '')}/v1/traces`
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'stp-backend' }),
    spanProcessors: [processor ?? new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url }) })],
  })
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(provider)
  return async () => {
    try {
      await provider.shutdown()
    } finally {
      trace.disable()
      propagation.disable()
      context.disable()
    }
  }
}

/** The current trace as plain data to store with an event; `{}` when there is none. */
export function traceCarrier() {
  const carrier = {}
  propagation.inject(context.active(), carrier)
  return carrier
}

function fail(span, err) {
  span.recordException(err)
  span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
}

/**
 * Run `fn` inside a span, ending it when `fn` settles and marking it failed if it throws.
 * @param {string} name
 * @param {object} options
 * @param {number} [options.kind] SpanKind, internal by default
 * @param {object} [options.attributes]
 * @param {object} [options.carrier] continue the trace stored by `traceCarrier`
 * @param {(span: object) => Promise<any>} fn
 */
export function withSpan(name, { kind = SpanKind.INTERNAL, attributes = {}, carrier = null } = {}, fn) {
  const parent = carrier ? propagation.extract(ROOT_CONTEXT, carrier) : context.active()
  return tracer().startActiveSpan(name, { kind, attributes }, parent, async (span) => {
    try {
      return await fn(span)
    } catch (err) {
      fail(span, err)
      throw err
    } finally {
      span.end()
    }
  })
}

/** Run `fn` in a span only when already inside a trace, so background polling is not traced. */
export function withChildSpan(name, attributes, fn) {
  return trace.getSpan(context.active()) ? withSpan(name, { attributes }, fn) : fn()
}

/** Polled constantly, or open for hours: neither makes a useful trace. */
const UNTRACED = new Set(['/api/health', '/api/ready', '/metrics', '/api/metrics/summary', '/api/events/stream'])

/** One server span per request, continuing the caller's trace when it sent a `traceparent`. */
export function traceRequests() {
  return function traceRequestsMiddleware(req, res, next) {
    if (UNTRACED.has(req.path)) return next()
    const parent = propagation.extract(ROOT_CONTEXT, req.headers)
    const span = tracer().startSpan(
      req.method,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': req.method, 'stp.request_id': req.id } },
      parent,
    )
    res.once('close', () => {
      const route = routeLabel(req)
      span.updateName(`${req.method} ${route}`)
      span.setAttributes({ 'http.route': route, 'http.response.status_code': res.statusCode })
      if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
      span.end()
    })
    return context.with(trace.setSpan(parent, span), next)
  }
}
