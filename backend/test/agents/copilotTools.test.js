import { describe, it, expect } from 'vitest'
import { COPILOT_TOOLS, executeCopilotTool } from '../../src/agents/copilotTools.js'
import { gatherToolData } from '../../src/agents/copilotAgent.js'

function recordingPg() {
  const calls = []
  return {
    calls,
    transaction: async (fn) => fn({ query: async (sql) => (calls.push(sql), []) }),
  }
}

describe('copilot tools', () => {
  it.each(COPILOT_TOOLS.map((t) => t.name))('%s opens its transaction READ ONLY before anything else', async (name) => {
    const pg = recordingPg()
    await executeCopilotTool(name, { orderId: '00000000-0000-4000-8000-000000000000', accountId: 'PAPER-001' }, { pg })
    expect(pg.calls[0]).toBe('SET TRANSACTION READ ONLY')
  })

  it('refuses to run without Postgres rather than return sample data', async () => {
    await expect(executeCopilotTool('get_order_details', { orderId: 'x' }, {})).rejects.toThrow(/Postgres/)
    expect(await gatherToolData('order 00000000-0000-4000-8000-000000000000', null)).toEqual({})
  })
})
