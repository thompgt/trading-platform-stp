-- What was asked of the model and what it answered, kept whole and never changed.
CREATE TABLE ai_interactions (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  agent          TEXT         NOT NULL,
  provider       TEXT         NOT NULL,
  model          TEXT         NOT NULL,
  outcome        TEXT         NOT NULL CHECK (outcome IN ('SUCCESS', 'INVALID', 'TIMEOUT', 'ERROR')),
  -- The whole conversation: instructions, question, every answer, and any correction asked for.
  messages       JSONB        NOT NULL,
  error          TEXT,
  attempts       INTEGER      NOT NULL,
  input_tokens   INTEGER      NOT NULL,
  output_tokens  INTEGER      NOT NULL,
  latency_ms     INTEGER      NOT NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX ai_interactions_recent_idx ON ai_interactions (created_at DESC);

CREATE FUNCTION ai_interactions_are_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ai_interactions is append-only: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ai_interactions_append_only BEFORE UPDATE OR DELETE ON ai_interactions
  FOR EACH ROW EXECUTE FUNCTION ai_interactions_are_append_only();
CREATE TRIGGER ai_interactions_no_truncate BEFORE TRUNCATE ON ai_interactions
  FOR EACH STATEMENT EXECUTE FUNCTION ai_interactions_are_append_only();
