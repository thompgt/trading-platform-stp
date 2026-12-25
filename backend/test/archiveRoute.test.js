import { describe, it, expect } from 'vitest'
import request from 'supertest'
import { createApp } from '../src/app.js'

const KEY = 'a-test-key-of-some-length'
const post = (body, options = {}) =>
  request(createApp({}, { apiKey: KEY, ...options })).post('/api/ops/archive').set('X-API-Key', KEY).send(body)

describe('POST /api/ops/archive', () => {
  it('needs the API key', async () => {
    await request(createApp({}, { apiKey: KEY })).post('/api/ops/archive').send({ from: '2026-12-01', to: '2026-12-01' }).expect(401)
  })

  it('refuses bad dates, long ranges and any attempt to choose the folder', async () => {
    const day = '2026-12-01'
    for (const [body, message] of [
      [{}, /from/],
      [{ from: day }, /to/],
      [{ from: '2026-02-30', to: day }, /YYYY-MM-DD/],
      [{ from: "2026-12-01'; DROP TABLE orders", to: day }, /YYYY-MM-DD/],
      [{ from: '2026-12-02', to: day }, /from is after to/],
      [{ from: '2026-12-01', to: '2027-01-01' }, /at most 31 days/],
      [{ from: day, to: day, dir: '/etc' }, /dir/],
    ]) {
      const res = await post(body).expect(400)
      expect(res.body.details.join('; ')).toMatch(message)
    }
  })

  it('says it needs Postgres, for the longest range allowed', async () => {
    const res = await post({ from: '2026-12-01', to: '2026-12-31' }).expect(503)
    expect(res.body.kind).toBe('unavailable')
  })

  it('takes one export at a time, and a failed one does not block the next', async () => {
    let fail
    const started = Promise.withResolvers()
    const pg = {
      transaction: () => new Promise((_, reject) => { fail = () => reject(new Error('gone')); started.resolve() }),
    }
    const app = createApp({}, { pg })
    const send = () => request(app).post('/api/ops/archive').send({ from: '2026-12-01', to: '2026-12-01' })
    const first = send().then((r) => r)
    await started.promise
    expect((await send().expect(409)).body.kind).toBe('already_running')
    fail()
    expect((await first).status).toBe(500)
    const third = send().then((r) => r)
    await new Promise((resolve) => setTimeout(resolve, 100))
    fail()
    expect((await third).status).toBe(500)
  })
})
