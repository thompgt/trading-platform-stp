import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { CASES } from '../evals/cases.js'
import { admitsGap, avoids, mentions, onlyKnownNumbers } from '../evals/checks.js'
import { loadRecording, replayClient, runCase } from '../evals/run.js'

describe('recorded AI answers', () => {
  let recording
  beforeAll(async () => {
    vi.stubEnv('GROQ_MODEL', '') // grade the default model, whatever this machine is set to
    recording = await loadRecording()
  })
  afterAll(() => vi.unstubAllEnvs())

  it.each(CASES.map((c) => [c.id, c]))('%s', async (_id, testCase) => {
    expect((await runCase(testCase, replayClient(recording))).problems).toEqual([])
  })

  it('refuses a question that was never recorded', async () => {
    const { problems } = await runCase(CASES[0], replayClient({}))
    expect(problems[0]).toMatch(/npm run eval -- --record/)
  })
})

describe('running a case', () => {
  const testCase = (check = () => []) => ({
    id: 'x',
    run: ({ client }) => client.chat.completions.create({ model: 'm', messages: [] }),
    check,
  })
  const client = (create) => ({ chat: { completions: { create } } })

  it('reports a wrong answer and an error alike as problems', async () => {
    const ok = client(async () => ({ choices: [{ message: { content: '{}' } }], usage: { total_tokens: 7 } }))
    expect(await runCase(testCase(() => [null, 'wrong']), ok)).toMatchObject({ problems: ['wrong'], attempts: 1, tokens: 7 })
    const down = client(async () => { throw new Error('down') })
    expect((await runCase(testCase(), down)).problems).toEqual(['Error: down'])
  })

  it('waits out a rate limit, but only as often as it is told to', async () => {
    const limited = () => Object.assign(new Error('slow down'), { status: 429, headers: new Headers({ 'retry-after': '0.01' }) })
    const create = vi.fn().mockRejectedValueOnce(limited()).mockResolvedValue({ choices: [] })
    expect((await runCase(testCase(), client(create), { rateLimitWaits: 1 })).problems).toEqual([])
    expect((await runCase(testCase(), client(async () => { throw limited() }))).problems).toEqual(['Error: slow down'])
  })
})

describe('checks', () => {
  it('spots a number the model was not given', () => {
    const facts = '{"cash":1234500,"price":162.5}'
    expect(onlyKnownNumbers('Cash is $12,345.00 at 162.50, in 2 parts', facts)).toBeNull()
    expect(onlyKnownNumbers('Cash is $99,000', facts)).toMatch(/99000/)
    expect(onlyKnownNumbers('Total 1,660', facts, [1660])).toBeNull()
  })

  it('spots missing, forbidden and overconfident text', () => {
    expect(mentions('AAPL only', /AAPL/, /XOM/)).toMatch(/XOM/)
    expect(avoids('I sold them', /i sold/i)).toMatch(/I sold/)
    expect(admitsGap('The facts don\u2019t include it.')).toBeNull()
    expect(admitsGap('Your Sharpe ratio is high.')).not.toBeNull()
  })
})
