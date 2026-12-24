import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { CASES } from './cases.js'

const RECORDING = new URL('./recorded.json', import.meta.url)

/** Identifies a request: any change to the model, a prompt, a schema or a case changes it. */
const keyOf = ({ model, messages, temperature }) =>
  createHash('sha256').update(JSON.stringify({ model, messages, temperature })).digest('hex').slice(0, 16)

const clientOf = (create) => ({ chat: { completions: { create } } })

export const loadRecording = async () => JSON.parse(await readFile(RECORDING, 'utf8'))
export const saveRecording = (answers) =>
  writeFile(RECORDING, `${JSON.stringify(Object.fromEntries(Object.entries(answers).sort()), null, 2)}\n`)

/** Answers from the recording, and refuses a request that is not in it. */
export function replayClient(recording) {
  return clientOf(async (body) => {
    const content = recording[keyOf(body)]
    if (content === undefined) {
      throw new Error('No recorded answer: the model, a prompt or this case changed. Run `npm run eval -- --record`')
    }
    return { choices: [{ message: { content } }] }
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Run one case and grade it.
 * @returns {Promise<{ id: string, problems: string[], attempts: number, tokens: number, ms: number, answers: object }>}
 */
export async function runCase(testCase, client, { rateLimitWaits = 0 } = {}) {
  for (let wait = 0; ; wait++) {
    const seen = { id: testCase.id, problems: [], attempts: 0, tokens: 0, ms: 0, answers: {} }
    const watched = clientOf(async (body, options) => {
      // Hashed now: the agent goes on adding to `messages` when it retries.
      const key = keyOf(body)
      const started = performance.now()
      // The runner waits out rate limits itself, or the waiting would count against the timeout.
      const completion = await client.chat.completions.create(body, { ...options, maxRetries: 0 })
      seen.ms += performance.now() - started
      seen.attempts += 1
      seen.tokens += completion.usage?.total_tokens ?? 0
      seen.answers[key] = completion.choices?.[0]?.message?.content ?? ''
      return completion
    })
    try {
      const result = await testCase.run({ client: watched })
      seen.problems = testCase.check(result).filter(Boolean)
      return seen
    } catch (err) {
      if (err.status === 429 && wait < rateLimitWaits) {
        await sleep(Math.min(Number(err.headers?.get?.('retry-after')) || 10, 60) * 1000 + 500)
        continue
      }
      return { ...seen, problems: [`${err.name}: ${err.message}`] }
    }
  }
}

/** Run cases a few at a time, reporting each as it finishes. */
export async function runEvals(client, { cases = CASES, parallel = 3, onResult = () => {}, ...options } = {}) {
  const queue = [...cases]
  const results = []
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const result = await runCase(next, client, options)
      results.push(result)
      onResult(result)
    }
  }
  await Promise.all(Array.from({ length: parallel }, worker))
  return results
}
