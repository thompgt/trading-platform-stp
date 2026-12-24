import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace'
import { z } from 'zod'
import { callGroqForJson, LlmValidationError } from '../src/agents/llmJson.js'
import { llmTokensTotal } from '../src/metrics/registry.js'
import { startTracing } from '../src/tracing.js'

const schema = z.object({ name: z.string() })

function client(...answers) {
  const create = async () => ({
    model: 'served-model',
    usage: { prompt_tokens: 100, completion_tokens: 20 },
    choices: [{ message: { content: answers.shift() } }],
  })
  return { chat: { completions: { create } } }
}

describe('tracing of model calls', () => {
  const exporter = new InMemorySpanExporter()
  let stop
  beforeAll(() => {
    stop = startTracing({ processor: new SimpleSpanProcessor({ exporter }) })
  })
  beforeEach(() => {
    exporter.reset()
    llmTokensTotal.reset()
  })
  afterEach(() => vi.unstubAllEnvs())
  afterAll(() => stop())

  const ask = (...answers) =>
    callGroqForJson({ systemPrompt: 'sys', userPrompt: 'the secret question', schema, agent: 'a', maxAttempts: 2, client: client(...answers) })
  const onlySpan = () => {
    const spans = exporter.getFinishedSpans()
    expect(spans).toHaveLength(1)
    return spans[0]
  }

  it('records the model, the attempts and the tokens of every attempt', async () => {
    await ask('not json', '{"name":"Ada"}')
    const span = onlySpan()
    expect(span.attributes).toMatchObject({
      'gen_ai.agent.name': 'a',
      'gen_ai.response.model': 'served-model',
      'gen_ai.usage.input_tokens': 200,
      'gen_ai.usage.output_tokens': 40,
      'stp.llm.attempts': 2,
    })
    expect(span.events.map((e) => e.name)).toEqual(['answer rejected'])
    const { values } = await llmTokensTotal.get()
    expect(Object.fromEntries(values.map((v) => [v.labels.direction, v.value]))).toEqual({ input: 200, output: 40 })
  })

  it('keeps questions and answers out of the trace, failures included', async () => {
    await expect(ask('the secret answer', 'the secret answer')).rejects.toThrow(LlmValidationError)
    const { attributes, events, status } = onlySpan()
    expect(JSON.stringify({ attributes, events, status })).not.toContain('secret')
    expect(attributes['gen_ai.usage.input_tokens']).toBe(200)
  })

  it('includes them when LLM_TRACE_CONTENT is true', async () => {
    vi.stubEnv('LLM_TRACE_CONTENT', 'true')
    await ask('{"name":"Ada"}')
    const { attributes } = onlySpan()
    expect(attributes['gen_ai.input.messages']).toContain('the secret question')
    expect(JSON.parse(attributes['gen_ai.output.messages'])[0].parts[0].content).toBe('{"name":"Ada"}')
  })
})
