/** Every question put to the model and its answer, in Postgres. */
export function aiInteractionStore(pg) {
  return {
    record({ agent, provider, model, outcome, messages, error, attempts, inputTokens, outputTokens, latencyMs }) {
      return pg.query(
        `INSERT INTO ai_interactions (agent, provider, model, outcome, messages, error, attempts, input_tokens, output_tokens, latency_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        // Postgres text cannot hold a NUL, which a model can still send.
        [agent, provider, model, outcome, JSON.stringify(messages).replaceAll('\\u0000', ''), error, attempts, inputTokens, outputTokens, latencyMs],
      )
    },

    async list({ agent, limit, offset }) {
      const rows = await pg.query(
        `SELECT *, count(*) OVER ()::int AS total FROM ai_interactions WHERE ($1::text IS NULL OR agent = $1)
          ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
        [agent ?? null, limit, offset],
      )
      return {
        total: rows[0]?.total ?? 0,
        interactions: rows.map((r) => ({
          id: r.id, agent: r.agent, provider: r.provider, model: r.model, outcome: r.outcome, messages: r.messages, error: r.error,
          attempts: r.attempts, inputTokens: r.input_tokens, outputTokens: r.output_tokens, latencyMs: r.latency_ms,
          at: r.created_at.toISOString(),
        })),
      }
    },
  }
}
