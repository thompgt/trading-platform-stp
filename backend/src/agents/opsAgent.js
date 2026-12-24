import { z } from 'zod'
import { RUNBOOKS } from './rag/runbookIndex.js'
import { callGroqForJson } from './llmJson.js'

export const PROPOSED_ACTIONS = ['SWEEP_FUNDS', 'AMEND_SSI', 'RETRY_INSTRUCTION', 'REJECT_CONFIRM', 'ESCALATE_MANUAL']
export const BREAK_TYPES = RUNBOOKS.map((r) => r.category)

export const OpsDiagnosisSchema = z.object({
  rootCause: z.string().min(10).max(500),
  severity: z.enum(['low', 'medium', 'high']),
  proposedAction: z.enum(PROPOSED_ACTIONS),
  actionRationale: z.string().min(15).max(600),
})

const SYSTEM_PROMPT = `You are the operations assistant for a paper-trading STP platform.
You are given a reconciliation or settlement break and the runbook that matches it. Explain
the likely root cause from the facts given — never invent facts that are not there — and
propose ONE remediation from the allowed actions for a human to approve or reject. You never
execute anything. Respond with a JSON object with exactly these fields: "rootCause",
"severity" (low|medium|high), "proposedAction" (one of ${PROPOSED_ACTIONS.join(', ')}),
"actionRationale".`

const FALLBACK_RUNBOOK = {
  id: 'RBK-GENERIC',
  title: 'General Ops Escalation',
  rootCause: 'No runbook matches this break type.',
  procedure: 'Escalate to the operations desk for investigation.',
  action: 'ESCALATE_MANUAL',
  riskLevel: 'medium',
}

/**
 * Diagnose a break and propose a remediation for a human to approve.
 *
 * The runbook is always found deterministically. Without a model the diagnosis *is* the
 * runbook, labelled `source: 'runbook'` so nobody mistakes it for an AI reading of the facts.
 * With GROQ_API_KEY set (opt-in; this sends the break facts to Groq), the model writes the
 * narrative, labelled `source: 'llm'`. Either way the proposal only ever waits for approval.
 *
 * @param {object} breakRecord
 * @param {object} [opts] passed to callGroqForJson; `useLlm` overrides the key check
 */
export async function diagnoseOpsBreak(breakRecord, { useLlm = Boolean(process.env.GROQ_API_KEY), ...opts } = {}) {
  const { id, breakType, symbol, side, quantity, requiredCashCents, availableCashCents } = breakRecord
  // Only the runbook written for this type. A keyword match would do for a search box, but here
  // it hands a break nobody has a procedure for the steps for some other one.
  const runbook = RUNBOOKS.find((r) => r.category === breakType) ?? FALLBACK_RUNBOOK
  const common = {
    breakId: id,
    runbookReference: `${runbook.id}: ${runbook.title}`,
    requiresApproval: true,
    status: 'PENDING_APPROVAL',
    diagnosedAt: new Date().toISOString(),
  }

  if (!useLlm) {
    return {
      ...common,
      source: 'runbook',
      rootCause: runbook.rootCause,
      severity: runbook.riskLevel,
      proposedAction: runbook.action,
      actionRationale: runbook.procedure,
    }
  }

  const facts = {
    breakType,
    symbol,
    side,
    quantity,
    cashShortfallCents:
      requiredCashCents != null && availableCashCents != null ? requiredCashCents - availableCashCents : null,
    runbook: { id: runbook.id, title: runbook.title, procedure: runbook.procedure, recommendedAction: runbook.action },
  }
  const { data } = await callGroqForJson({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: `Break facts (JSON):\n${JSON.stringify(facts, null, 2)}`,
    schema: OpsDiagnosisSchema,
    agent: 'ops_incident_response',
    ...opts,
  })
  return { ...common, source: 'llm', ...data }
}
