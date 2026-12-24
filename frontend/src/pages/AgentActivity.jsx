import { Card, Badge } from '../components/ui.jsx'
import { getAiInteractions } from '../api/backend.js'
import { useLoad } from '../lib/useLoad.js'
import { agents } from '../data/mockData.js'

export default function AgentActivity() {
  return (
    <div className="page">
      <div className="page-head">
        <h1>Agent Activity</h1>
        <p className="page-lede">
          The planned agent roster (workplan.md §2), and a record of every question put to the
          AI model with its answer.
        </p>
      </div>

      <Card title="Agent Roster">
        <table className="data-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Domain</th>
              <th>Nature</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {agents.map((a) => (
              <tr key={a.name}>
                <td>{a.name}</td>
                <td>{a.domain}</td>
                <td>{a.nature}</td>
                <td>
                  <Badge status={a.status} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <AiRecord />
    </div>
  )
}

const OUTCOME_TONE = { SUCCESS: 'healthy', INVALID: 'warning', TIMEOUT: 'warning', ERROR: 'alert' }

function AiRecord() {
  const { data, error, loading } = useLoad(getAiInteractions)
  return (
    <Card title="AI record" subtitle="Kept whole and never edited, newest first">
      {loading && <p className="empty-state">Loading the record…</p>}
      {error && <p className="error-banner">Could not load the record: {error}</p>}
      {data?.interactions.length === 0 && <p className="empty-state">The model has not been asked anything yet.</p>}
      {data?.interactions.map((i) => (
        <details key={i.id}>
          <summary>
            {new Date(i.at).toLocaleString()} <strong>{i.agent}</strong> <Badge status={OUTCOME_TONE[i.outcome]}>{i.outcome}</Badge>{' '}
            <span className="simple-list-meta">
              {i.model}, {i.inputTokens + i.outputTokens} tokens, {(i.latencyMs / 1000).toFixed(1)} s
            </span>
          </summary>
          {i.error && <p className="error-banner">{i.error}</p>}
          {i.messages.map((m, n) => (
            <div className="ai-draft-box" key={n}>
              <div className="ai-draft-label">{m.role}</div>
              <p className="ai-message">{m.content}</p>
            </div>
          ))}
        </details>
      ))}
    </Card>
  )
}
