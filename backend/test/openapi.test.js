import { describe, it, expect } from 'vitest'
import { readdirSync } from 'node:fs'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { openApiRouter, buildOpenApi } from '../src/openapi.js'
import { accountsRouter } from '../src/routes/accounts.js'
import { aiRouter } from '../src/routes/ai.js'
import { analyticsRouter } from '../src/routes/analytics.js'
import { copilotRouter } from '../src/routes/copilot.js'
import { dataRouter } from '../src/routes/data.js'
import { eventsRouter } from '../src/routes/events.js'
import { healthRouter } from '../src/routes/health.js'
import { instrumentsRouter } from '../src/routes/instruments.js'
import { metricsRouter } from '../src/routes/metrics.js'
import { opsRouter } from '../src/routes/ops.js'
import { ordersRouter } from '../src/routes/orders.js'
import { settlementRouter } from '../src/routes/settlement.js'
import { simulationRouter } from '../src/routes/simulation.js'
import { strategyRouter } from '../src/routes/strategy.js'
import { tradingRouter } from '../src/routes/trading.js'

/** Where app.js mounts each file in src/routes. */
const MOUNTS = {
  accounts: ['/api/accounts', accountsRouter()],
  ai: ['/api/ai', aiRouter()],
  analytics: ['/api/analytics', analyticsRouter({})],
  copilot: ['/api/copilot', copilotRouter()],
  data: ['/api/data', dataRouter({})],
  events: ['/api/events', eventsRouter()],
  health: ['', healthRouter({}, {})],
  instruments: ['/api/instruments', instrumentsRouter()],
  metrics: ['', metricsRouter()],
  ops: ['/api/ops', opsRouter()],
  orders: ['/api/orders', ordersRouter()],
  settlement: ['/api/settlement', settlementRouter()],
  simulation: ['/api/simulation', simulationRouter({})],
  strategy: ['/api/strategy', strategyRouter()],
  trading: ['/api/trading', tradingRouter()],
}

function routesOf([prefix, router]) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap(({ route }) =>
      Object.keys(route.methods).map((method) => {
        const path = (prefix + route.path).replace(/(.)\/$/, '$1').replace(/:(\w+)/g, '{$1}')
        return `${method} ${path}`
      }),
    )
}

describe('OpenAPI document', () => {
  const document = buildOpenApi()

  it('describes every route the app serves, and no others', () => {
    expect(readdirSync(new URL('../src/routes', import.meta.url)).sort()).toEqual(Object.keys(MOUNTS).map((n) => `${n}.js`).sort())
    const served = [...Object.values(MOUNTS), ['', openApiRouter()]].flatMap(routesOf)
    const described = Object.entries(document.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m} ${path}`))
    expect(described.sort()).toEqual(served.sort())
  })

  it('takes request rules from the schemas that enforce them', () => {
    const body = document.paths['/api/orders'].post.requestBody.content['application/json'].schema
    expect(body.required).toEqual(['clientOrderId', 'accountId', 'symbol', 'side', 'orderType', 'quantity'])
    expect(body.properties.side.enum).toEqual(['BUY', 'SELL'])
    const fetchBody = document.paths['/api/data/fetch'].post.requestBody.content['application/json'].schema
    expect(fetchBody.properties.period1.anyOf[1]).toEqual({ type: 'string', format: 'date-time' })
  })

  it('has unique operation ids and no dangling references', () => {
    const ids = Object.values(document.paths).flatMap((ops) => Object.values(ops).map((op) => op.operationId))
    expect(new Set(ids).size).toBe(ids.length)
    for (const [, name] of JSON.stringify(document).matchAll(/#\/components\/schemas\/(\w+)/g)) {
      expect(document.components.schemas).toHaveProperty(name)
    }
  })

  it('is served without a key, while the API behind it still needs one', async () => {
    const app = createApp({}, { apiKey: 'a-test-key-of-some-length' })
    const res = await request(app).get('/api/openapi.json').expect(200)
    expect(res.body.openapi).toBe('3.1.0')
    await request(app).get('/api/orders').expect(401)
  })
})
