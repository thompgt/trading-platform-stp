/**
 * `npm run eval -- [--record] [--runs n] [--only text]`
 *
 * Asks the configured Groq model every question in cases.js and grades the answers. Needs
 * GROQ_API_KEY; sends only the made-up data in cases.js. `--record` saves the answers for the
 * test suite to replay, and only when every one passed.
 */
import 'dotenv/config'
import { parseArgs } from 'node:util'
import { getGroqClient, getGroqModel } from '../src/agents/groqClient.js'
import { CASES } from './cases.js'
import { runEvals, saveRecording } from './run.js'

try {
  const { values } = parseArgs({
    options: { record: { type: 'boolean' }, runs: { type: 'string', default: '1' }, only: { type: 'string', default: '' } },
  })
  const runs = Number(values.runs)
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a whole number, 1 or more')
  if (values.record && (runs > 1 || values.only)) throw new Error('--record saves one complete run: leave out --runs and --only')
  const selected = CASES.filter((c) => c.id.includes(values.only))
  if (selected.length === 0) throw new Error(`No case matches "${values.only}"`)

  console.log(`${selected.length} cases x ${runs} on ${getGroqModel()}`)
  const results = await runEvals(getGroqClient(), {
    cases: Array.from({ length: runs }, () => selected).flat(),
    rateLimitWaits: 10,
    onResult: ({ id, problems, attempts, tokens, ms }) => {
      console.log(`${problems.length ? 'FAIL' : 'ok  '} ${id}  ${Math.round(ms)}ms ${tokens} tokens${attempts > 1 ? ` ${attempts} attempts` : ''}`)
      for (const problem of problems) console.log(`       ${problem}`)
    },
  })
  const failed = results.filter((r) => r.problems.length > 0)
  const sum = (key) => results.reduce((total, r) => total + r[key], 0)
  console.log(`${results.length - failed.length}/${results.length} passed, ${sum('attempts')} calls, ${sum('tokens')} tokens`)
  if (failed.length > 0) {
    for (const { id, answers } of failed) console.log(`\n${id} answered:\n${Object.values(answers).join('\n')}`)
    process.exitCode = 1
  } else if (values.record) {
    await saveRecording(Object.assign({}, ...results.map((r) => r.answers)))
    console.log('Saved to evals/recorded.json')
  }
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
}
