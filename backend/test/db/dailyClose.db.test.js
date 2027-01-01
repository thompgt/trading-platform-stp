import { it, expect, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { alwaysOpen, describeDb, freshDatabase, seed } from './harness.js'
import { createApp } from '../../src/app.js'
import { callGroqForJson, setInteractionRecorder } from '../../src/agents/llmJson.js'
import { DailyScheduler, closeDay, listDailyRuns, runDailyClose } from '../../src/daily/dailyRun.js'
import { loadBars } from '../../src/data/marketData.js'
import { openDatabase, initSchema } from '../../src/db/duckdb.js'
import { createQuotes } from '../../src/instruments/quotes.js'
import { executeOrder } from '../../src/pipeline/executeOrder.js'
import { settleExecution } from '../../src/pipeline/settleExecution.js'
import { CLOSE_DELAY_MS, addBusinessDays, isoDate, lastClosedSession } from '../../src/posttrade/calendar.js'
import { aiInteractionStore } from '../../src/stores/aiInteractionStore.js'
import { z } from 'zod'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const ACCOUNT = 'PAPER-001'

describeDb('daily close', () => {
  let db
  let duck
  let app
  let deps
  let market
  let asOf

  beforeEach(async () => {
    db = await freshDatabase()
    duck = openDatabase(':memory:')
    await initSchema(duck)
    asOf = lastClosedSession(new Date(), CLOSE_DELAY_MS)
    // What the provider would answer: a price for every session, and any events.
    market = { AAPL: { price: 150 }, SPY: { price: 500 } }
    deps = { pg: db.pg, db: duck, quotes: createQuotes({ db: duck, pg: db.pg }), benchmark: 'SPY', logger: quiet, fetchData, isOpen: alwaysOpen }
    await seed(db.pg, { symbols: ['AAPL'] })
    app = createApp(duck, { ...deps, logger: undefined })
  })
  afterEach(() => db?.drop())

  async function fetchData(symbol, { period1, period2, interval = '1d' }) {
    const listed = market[symbol]
    if (!listed) throw new Error('404 from provider')
    const { price, splits = [], dividends = [], until = asOf } = listed
    const bars = []
    for (let day = until; new Date(day) >= new Date(period1); day = isoDate(addBusinessDays(day, -1))) {
      if (new Date(day) > new Date(period2)) continue
      bars.unshift({ symbol, barSize: interval, ts: new Date(`${day}T00:00:00Z`), open: price, high: price, low: price, close: price, volume: 1e8 })
    }
    return { bars, splits, dividends, instrument: { symbol, name: `${symbol} Inc.`, assetClass: 'EQUITY', currency: 'USD', exchange: 'NMS' } }
  }
  const before = (n) => isoDate(addBusinessDays(asOf, -n))

  async function buy(quantity) {
    const res = await request(app).post('/api/orders').send({
      clientOrderId: randomUUID(), accountId: ACCOUNT, symbol: 'AAPL', side: 'BUY', orderType: 'MARKET', quantity,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
    for (const id of (await executeOrder(deps, res.body.order.id)).executionIds) await settleExecution(deps, id)
  }
  /** Move the opening deposit, trades and lots into the past, so yesterday's close includes them. */
  async function age(days) {
    await db.pg.query('ALTER TABLE journal_entries DISABLE TRIGGER USER')
    await db.pg.query(`UPDATE journal_entries SET posted_at = posted_at - make_interval(days => $1)`, [days])
    await db.pg.query('UPDATE position_movements SET effective_on = effective_on - $1::int', [days])
    await db.pg.query('UPDATE tax_lots SET opened_on = opened_on - $1::int', [days])
  }
  const fetchBars = (symbol, start) =>
    request(app).post('/api/data/fetch').send({ symbol, period1: start, period2: new Date().toISOString() })

  it('refreshes prices, takes a snapshot and reconciles, once a day', async () => {
    expect((await fetchBars('AAPL', before(10))).status).toBe(200)
    await buy(100)
    await age(20)
    market.AAPL.price = 160
    const run = await runDailyClose(deps)
    expect(run).toMatchObject({ date: asOf, status: 'COMPLETED', result: { snapshots: [ACCOUNT], unreconciled: [], notRefreshed: [] } })
    expect(run.result.refreshed).toEqual(['AAPL', 'SPY'])
    const { positions } = await db.pg.one('SELECT positions FROM portfolio_snapshots')
    expect(positions).toMatchObject([{ symbol: 'AAPL', name: 'AAPL Inc.', price: 160, marketValue: 16_000 }])
    expect((await request(app).get(`/api/accounts/${ACCOUNT}/reconciliations`)).body.reconciliations).toMatchObject([{ date: asOf, reconciled: true }])

    expect(await runDailyClose(deps)).toBeNull()
    expect(await db.pg.one('SELECT count(*)::int AS n FROM portfolio_snapshots')).toEqual({ n: 1 })
  })

  it('runs on one instance only, and again by hand', async () => {
    const runs = await Promise.all([runDailyClose(deps), runDailyClose(deps), runDailyClose(deps)])
    expect(runs.filter(Boolean)).toHaveLength(1)
    const scheduler = new DailyScheduler(deps)
    const byHand = createApp(duck, { ...deps, logger: undefined, scheduler })
    const { body } = await request(byHand).post('/api/ops/daily-runs').expect(200)
    expect(body.run).toMatchObject({ status: 'COMPLETED', attempts: 2 })
    expect((await request(byHand).get('/api/ops/daily-runs')).body.runs).toHaveLength(1)
  })

  it('keeps the snapshot of a closed day once the account trades again, and does not invent a missing one', async () => {
    await fetchBars('AAPL', before(10))
    await buy(100)
    await age(20)
    await runDailyClose(deps)
    const stored = () => db.pg.query('SELECT as_of::text AS as_of, equity_cents, cash_cents, positions, created_at FROM portfolio_snapshots')
    const closed = await stored()

    await buy(50)
    // Today can be the closed session itself, so date the trade to the day after it.
    await db.pg.query(`UPDATE position_movements SET effective_on = $1::date + 1 WHERE quantity = 50`, [asOf])
    market.AAPL.price = 170
    const again = await runDailyClose(deps, { again: true })
    const skipped = { accountId: ACCOUNT, reason: 'the account has changed since that day', kept: true }
    expect(again).toMatchObject({ status: 'COMPLETED', result: { refreshed: ['AAPL', 'SPY'], snapshots: [], snapshotsSkipped: [skipped], unreconciled: [] } })
    expect(await stored()).toEqual(closed)

    await db.pg.query('DELETE FROM portfolio_snapshots')
    const missing = await runDailyClose(deps, { again: true })
    expect(missing).toMatchObject({ status: 'COMPLETED', result: { snapshots: [], snapshotsSkipped: [{ ...skipped, kept: false }] } })
    expect(await stored()).toEqual([])
  })

  it('keeps the snapshot of a closed day once cash has moved', async () => {
    await age(20)
    await runDailyClose(deps)
    await request(app).post(`/api/accounts/${ACCOUNT}/transfers`).send({ direction: 'DEPOSIT', amount: 500, reference: 'later' }).expect(201)
    await db.pg.query(`UPDATE journal_entries SET posted_at = ($1::date + 1 + time '12:00') AT TIME ZONE 'America/New_York' WHERE description = 'Deposit'`, [asOf])
    expect(await runDailyClose(deps, { again: true })).toMatchObject({ result: { snapshots: [], snapshotsSkipped: [{ kept: true }] } })
    expect(await db.pg.one('SELECT equity_cents FROM portfolio_snapshots')).toEqual({ equity_cents: '100000000' })
  })

  it('fails and tries again later when a price an account needs is missing, and gives up waiting in the end', async () => {
    market.AAPL.until = before(1) // the provider does not have the day yet
    await fetchBars('AAPL', before(10))
    await buy(100)
    await age(20)
    expect(await runDailyClose(deps)).toMatchObject({ status: 'FAILED', result: { error: expect.stringMatching(/No .* price for AAPL/) } })
    expect(await db.pg.one('SELECT count(*)::int AS n FROM portfolio_snapshots')).toEqual({ n: 0 })
    expect(await runDailyClose(deps)).toBeNull() // not before a pause

    const result = await closeDay(deps, asOf, { acceptStale: true })
    expect(result.notRefreshed).toEqual([{ symbol: 'AAPL', reason: `latest bar is ${before(1)}` }])

    await db.pg.query(`UPDATE daily_runs SET finished_at = now() - interval '1 hour'`)
    market.AAPL.until = asOf
    expect(await runDailyClose(deps)).toMatchObject({ status: 'COMPLETED', attempts: 2, result: { notRefreshed: [] } })
  })

  it('takes over a run a crash left behind', async () => {
    await db.pg.query(`INSERT INTO daily_runs (business_date, status, started_at) VALUES ($1, 'RUNNING', now())`, [asOf])
    expect(await runDailyClose(deps)).toBeNull()
    await db.pg.query(`UPDATE daily_runs SET started_at = now() - interval '2 hours'`)
    expect(await runDailyClose(deps)).toMatchObject({ status: 'COMPLETED', attempts: 2 })
    expect(await listDailyRuns(db.pg)).toHaveLength(1)
  })

  it('downloads the whole history again on a split, and keeps the position worth the same', async () => {
    await fetchBars('AAPL', before(60))
    await buy(100)
    await age(20)
    Object.assign(market.AAPL, { price: 75, splits: [{ exDate: asOf, numerator: 2, denominator: 1 }] })
    const run = await runDailyClose(deps)
    expect(run.status, JSON.stringify(run.result)).toBe('COMPLETED')
    expect(new Set((await loadBars(duck, 'AAPL')).map((b) => b.close))).toEqual(new Set([75]))
    const { body } = await request(app).get(`/api/accounts/${ACCOUNT}`)
    expect(body.positions).toMatchObject([{ quantity: 200, marketValue: 15_000 }])
  })

  it('credits a dividend at what was paid, though the provider restates it for a later split', async () => {
    await fetchBars('AAPL', before(60))
    await buy(100)
    await age(60)
    Object.assign(market.AAPL, {
      price: 75, splits: [{ exDate: before(1), numerator: 2, denominator: 1 }], dividends: [{ exDate: before(5), amount: 0.5 }],
    })
    await fetchBars('AAPL', before(10))
    const { corporateActions } = (await request(app).get(`/api/accounts/${ACCOUNT}/corporate-actions`)).body
    expect(corporateActions).toMatchObject([{ type: 'SPLIT', ratio: '2:1', quantity: 100 }, { type: 'DIVIDEND', amount: 1, quantity: 100, cash: 100 }])
  })
})

describeDb('AI record', () => {
  let db
  beforeEach(async () => {
    db = await freshDatabase()
    setInteractionRecorder(aiInteractionStore(db.pg).record)
  })
  afterEach(async () => {
    setInteractionRecorder(null)
    await db?.drop()
  })
  const client = (...answers) => ({
    chat: { completions: { create: async () => {
      const content = answers.shift()
      if (content instanceof Error) throw content
      return { choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
    } } },
  })
  const ask = (c) => callGroqForJson({ systemPrompt: 'Be brief.', userPrompt: 'How much?', schema: z.object({ n: z.number() }), agent: 'test', client: c, maxAttempts: 2 })

  it('keeps every question, answer and failure, and lets nobody rewrite them', async () => {
    await ask(client('nonsense', '{"n":1}'))
    await expect(ask(client('{}', '{}'))).rejects.toThrow()
    await expect(ask(client(new Error('socket closed')))).rejects.toThrow('socket closed')

    const duck = openDatabase(':memory:')
    await initSchema(duck)
    const { body } = await request(createApp(duck, { pg: db.pg })).get('/api/ai/interactions').expect(200)
    expect(body.total).toBe(3)
    expect(body.interactions.map((i) => [i.outcome, i.attempts])).toEqual([['ERROR', 1], ['INVALID', 2], ['SUCCESS', 2]])
    const first = body.interactions.at(-1)
    expect(first).toMatchObject({ agent: 'test', inputTokens: 20, outputTokens: 10 })
    expect(first.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant'])
    expect(first.messages.at(-1).content).toBe('{"n":1}')
    await expect(db.pg.query('DELETE FROM ai_interactions')).rejects.toThrow(/append-only/)
  })

  it('still returns an answer whose record could not be written', async () => {
    setInteractionRecorder(async () => { throw new Error('database down') })
    await expect(ask(client('{"n":2}'))).resolves.toMatchObject({ data: { n: 2 } })
  })
})
