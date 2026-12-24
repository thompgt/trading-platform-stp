-- The state the straight-through pipeline needs: what happened to each fill at settlement,
-- the breaks that need a human, and the batch settlement runs that used to live in memory.

-- Exact cost of the shares held. avg_cost_micros is rounded per share, so relieving a sale at
-- average cost would leave stray cents in "Securities at cost" once a position is closed.
ALTER TABLE positions ADD COLUMN cost_cents BIGINT NOT NULL DEFAULT 0 CHECK (cost_cents >= 0);

-- One row per execution: its presence means settlement was attempted, which is what makes
-- processing a fill twice harmless.
CREATE TABLE settlements (
  execution_id      UUID         PRIMARY KEY REFERENCES executions (id),
  order_id          UUID         NOT NULL REFERENCES orders (id),
  account_id        TEXT         NOT NULL REFERENCES accounts (id),
  status            TEXT         NOT NULL CHECK (status IN ('SETTLED', 'FAILED')),
  net_cash_cents    BIGINT       NOT NULL CHECK (net_cash_cents >= 0),
  journal_entry_id  UUID         REFERENCES journal_entries (id),
  attempts          INTEGER      NOT NULL DEFAULT 1,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  settled_at        TIMESTAMPTZ,
  CONSTRAINT settled_means_posted
    CHECK ((status = 'SETTLED') = (journal_entry_id IS NOT NULL AND settled_at IS NOT NULL))
);

CREATE INDEX settlements_order_idx ON settlements (order_id);
CREATE INDEX settlements_failed_idx ON settlements (account_id) WHERE status = 'FAILED';

CREATE TABLE ops_breaks (
  id            TEXT         PRIMARY KEY,
  break_type    TEXT         NOT NULL,
  reported_by   TEXT         NOT NULL,
  -- Set when the settlement engine raised the break, so it can be retried.
  execution_id  UUID         REFERENCES executions (id),
  -- The facts as reported; the shape differs per break type.
  details       JSONB        NOT NULL DEFAULT '{}'::jsonb,
  diagnosis     JSONB        NOT NULL,
  status        TEXT         NOT NULL DEFAULT 'PENDING_APPROVAL'
                CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'RESOLVED')),
  decided_by    TEXT,
  decision      JSONB,
  reported_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  -- Maker-checker, enforced here as well as in the API.
  CONSTRAINT maker_is_not_checker CHECK (decided_by IS NULL OR decided_by <> reported_by)
);

CREATE INDEX ops_breaks_reported_idx ON ops_breaks (reported_at DESC);
-- At most one open break per fill.
CREATE UNIQUE INDEX ops_breaks_open_execution_idx ON ops_breaks (execution_id)
  WHERE status IN ('PENDING_APPROVAL', 'APPROVED');

CREATE TABLE settlement_runs (
  run_id      TEXT         PRIMARY KEY,
  session_id  TEXT,
  symbol      TEXT         NOT NULL,
  -- The whole result, exactly as returned: a report is a record of what was said at the time.
  result      JSONB        NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX settlement_runs_created_idx ON settlement_runs (created_at);
