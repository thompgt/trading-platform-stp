import { z } from 'zod'
import { callGroqForJson } from './llmJson.js'
import { COPILOT_TOOLS, executeCopilotTool } from './copilotTools.js'

const CopilotAnswerSchema = z.object({
  answer: z.string().min(15).max(1200),
  usedFacts: z.array(z.string()).max(10).default([]),
})

const SYSTEM_PROMPT = `You are the Reporting & Charting Agent's research copilot for a
trading platform. You answer questions ONLY using the JSON facts about the portfolio given
to you in the user message — never invent prices, positions, or P&L that aren't present in
those facts. If the facts don't contain what's needed to answer, say so plainly instead of
guessing. You can only answer questions: you cannot place, change or cancel orders or move
money, so if asked to do any of that, say that you cannot. Always answer in at least one complete sentence (never a bare symbol or number
with no explanation), and list the fact strings you relied on in usedFacts.`

const UUID_IN_TEXT = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const ACCOUNT_IN_TEXT = /\b[A-Z][A-Z0-9]*-\d+\b/g

/**
 * Look up the platform records a question names: each order id (a UUID) and each
 * account-shaped id (PAPER-001). Read-only; ids that match nothing come back as
 * `{ found: false }` so the model can say so instead of guessing. Without Postgres there is
 * nothing to look up and the result is empty.
 */
export async function gatherToolData(question, pg) {
  if (!pg) return {}
  const data = {}
  for (const orderId of new Set(question.match(UUID_IN_TEXT) ?? [])) {
    data[`order:${orderId}`] = await executeCopilotTool('get_order_details', { orderId }, { pg })
    data[`auditTrail:${orderId}`] = await executeCopilotTool('get_order_audit_trail', { orderId }, { pg })
  }
  for (const accountId of new Set(question.match(ACCOUNT_IN_TEXT) ?? [])) {
    data[`account:${accountId}`] = await executeCopilotTool('get_account_positions', { accountId }, { pg })
  }
  return data
}

/**
 * Answer a natural-language question grounded in a caller-supplied facts object (e.g.
 * current positions/P&L) plus whatever platform records the question names, read with the
 * read-only copilot tools. Returns a schema-validated { answer, usedFacts, toolData }
 * object, or throws LlmValidationError if the model can't produce valid output within a
 * few retries. There is no answer without the model: nothing is made up in its place.
 */
export async function answerCopilotQuery({ question, facts, pg = null }, opts = {}) {
  const trimmed = (question ?? '').trim()
  if (!trimmed) {
    throw new Error('question is required')
  }

  const toolData = await gatherToolData(trimmed, pg)
  const grounding = Object.keys(toolData).length > 0 ? { ...facts, platformRecords: toolData } : facts
  const userPrompt = `Facts (JSON):\n${JSON.stringify(grounding, null, 2)}\n\nQuestion: ${trimmed}`
  const { data, attempts } = await callGroqForJson({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    schema: CopilotAnswerSchema,
    agent: 'research_copilot',
    ...opts,
  })

  return { ...data, attempts, toolData }
}

export { CopilotAnswerSchema, COPILOT_TOOLS }
