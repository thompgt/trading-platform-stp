/**
 * Contextual RAG Runbook & Resolution Knowledge Base.
 *
 * Contains operational procedures, counterparty rules, and institutional resolution runbooks.
 */

export const RUNBOOKS = [
  {
    id: 'RBK-001',
    category: 'SETTLEMENT_FAIL_INSUFFICIENT_FUNDS',
    title: 'Settlement Cash Shortfall Resolution',
    symptom: 'Insufficient cash in settlement account to fund DVP buy instruction.',
    rootCause: 'Intraday settlement obligation exceeds available cash prior to incoming wire or repo sweep.',
    procedure: '1. Check unallocated cash buffer in Treasury repo account. 2. If available, initiate intraday liquidity sweep. 3. If unavailable, notify desk trader and defer settlement to secondary afternoon clearing cycle.',
    action: 'SWEEP_FUNDS',
    riskLevel: 'medium',
  },
  {
    id: 'RBK-002',
    category: 'SSI_MISMATCH',
    title: 'Standard Settlement Instruction (SSI) Discrepancy',
    symptom: 'Counterparty confirm references an invalid or outdated clearing BIC or DTC participant ID.',
    rootCause: 'Counterparty updated custodian settlement details without synchronizing static data in internal directory.',
    procedure: '1. Cross-reference Depository Trust & Clearing Corp (DTCC) ALERT registry for counterparty BIC. 2. Verify effective date of updated instruction. 3. Amend local SSI static table and re-issue matching advice.',
    action: 'AMEND_SSI',
    riskLevel: 'low',
  },
  {
    id: 'RBK-003',
    category: 'PRICE_TOLERANCE_BREAK',
    title: 'Execution Price Disagreement on Affirmation',
    symptom: 'Broker confirm price differs from internal fill capture price by more than 0.01.',
    rootCause: 'Exchange fee or exchange rate was improperly incorporated into gross price by executing broker.',
    procedure: '1. Query raw venue execution report time and sales. 2. If internal price is confirmed by tape, reject counterparty confirm with DK (Don\'t Know) tag. 3. If fee was missing internally, post price adjustment journal entry.',
    action: 'REJECT_CONFIRM',
    riskLevel: 'high',
  },
  {
    id: 'RBK-004',
    category: 'CUSTODIAN_POSITION_BREAK',
    title: 'Custodian Statement Position Reconciliation Break',
    symptom: 'End-of-day custodian statement reflects fewer shares than internal blotter.',
    rootCause: 'Trade executed near market close was held in clearing pending overnight batch affirmation.',
    procedure: '1. Inspect pending settlement queues for trade ID. 2. Verify whether custodian acknowledgement MT548 was received. 3. Resubmit instruction MT541 if status is unacknowledged.',
    action: 'RETRY_INSTRUCTION',
    riskLevel: 'medium',
  },
]

/**
 * Rank runbooks for a break: an exact category match first, then those whose title, symptom
 * or root cause contain every word of the query, most matching words first. Keyword search,
 * not embeddings — small, deterministic and testable; nothing leaves the process.
 *
 * @param {string} query
 * @param {string|null} [category]
 * @returns {object[]} matches, best first; empty when nothing matches
 */
export function searchRunbooks(query = '', category = null) {
  const words = String(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2)
  return RUNBOOKS.map((rbk) => {
    const text = `${rbk.title} ${rbk.symptom} ${rbk.rootCause}`.toLowerCase()
    const hits = words.filter((w) => text.includes(w)).length
    return { rbk, score: (category && rbk.category === category ? 1000 : 0) + hits }
  })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ rbk }) => rbk)
}
