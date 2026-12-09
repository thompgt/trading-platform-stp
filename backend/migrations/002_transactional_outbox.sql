-- Transactional outbox pattern table:
-- Ensures at-least-once event delivery to Kafka/event broker without two-phase commit.
-- Outbox records are written atomically within the same Postgres transaction as domain changes (orders, executions, ledger).
-- An asynchronous relay worker picks up 'PENDING' events and dispatches them to the broker.

CREATE TABLE outbox_events (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  aggregate_type  TEXT         NOT NULL,
  aggregate_id    TEXT         NOT NULL,
  event_type      TEXT         NOT NULL,
  topic           TEXT         NOT NULL,
  payload         JSONB        NOT NULL,
  status          TEXT         NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED')),
  retry_count     INTEGER      NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  published_at    TIMESTAMPTZ
);

CREATE INDEX outbox_events_pending_idx ON outbox_events (created_at)
  WHERE status = 'PENDING';

CREATE INDEX outbox_events_aggregate_idx ON outbox_events (aggregate_type, aggregate_id);

-- The relay's backlog gauges count FAILED rows on every sweep; without this the count scans
-- the whole table, which only ever grows.
CREATE INDEX outbox_events_failed_idx ON outbox_events (created_at)
  WHERE status = 'FAILED';
