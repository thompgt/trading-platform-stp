-- What each account was worth at the end of each day, the daily checks on its books, and a
-- record of the daily job that writes both.
CREATE TABLE portfolio_snapshots (
  account_id        TEXT         NOT NULL REFERENCES accounts (id),
  as_of             DATE         NOT NULL,
  equity_cents      BIGINT       NOT NULL,
  cash_cents        BIGINT       NOT NULL,
  -- Running totals since the account opened. A period's figure is the difference between two
  -- snapshots, so nothing is lost when a day is missed.
  net_deposits_cents BIGINT      NOT NULL,
  realised_cents    BIGINT       NOT NULL,
  dividends_cents   BIGINT       NOT NULL,
  fees_cents        BIGINT       NOT NULL,
  unrealised_cents  BIGINT       NOT NULL,
  positions         JSONB        NOT NULL,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, as_of)
);

CREATE TABLE reconciliations (
  account_id  TEXT         NOT NULL REFERENCES accounts (id),
  as_of       DATE         NOT NULL,
  reconciled  BOOLEAN      NOT NULL,
  checks      JSONB        NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, as_of)
);

-- One row per business day. Claiming it is what stops two instances running the same day.
CREATE TABLE daily_runs (
  business_date  DATE         PRIMARY KEY,
  status         TEXT         NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
  attempts       INTEGER      NOT NULL DEFAULT 1,
  result         JSONB,
  started_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);
