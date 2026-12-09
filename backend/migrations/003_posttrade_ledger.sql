-- Post-trade books: trading accounts, allocations, positions and a double-entry journal.
--
-- Units, the same everywhere in this schema:
--   * money amounts are BIGINT integer cents            (columns end in _cents)
--   * per-share prices are BIGINT micro-dollars, 1e-6   (columns end in _micros; this is the
--     same unit as orders.limit_price and executions.price in 001: ten-thousandths of a cent)
--   * quantities are NUMERIC(28,8), as in 001
--
-- The journal is the record of what happened to money and securities, so the database
-- enforces its two rules itself rather than trusting every caller:
--   1. every entry balances: total debits = total credits, checked at COMMIT
--   2. nothing posted is ever changed or deleted; a mistake is corrected by a reversing entry

-- Trading accounts. Every order, allocation, position and journal line belongs to one.
CREATE TABLE accounts (
  id            TEXT         PRIMARY KEY,
  name          TEXT         NOT NULL,
  base_currency CHAR(3)      NOT NULL DEFAULT 'USD' CHECK (base_currency ~ '^[A-Z]{3}$'),
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- 001 created orders before accounts existed; tie them together now. NOT VALID skips
-- checking rows that already exist (there are none in a fresh database) but enforces the
-- constraint on every new or changed row.
ALTER TABLE orders
  ADD CONSTRAINT orders_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) NOT VALID;

-- The chart of accounts, mirroring CHART_OF_ACCOUNTS in src/posttrade/ledger.js. A journal
-- line can only post to an account listed here.
CREATE TABLE ledger_accounts (
  code  TEXT  PRIMARY KEY,
  name  TEXT  NOT NULL,
  type  TEXT  NOT NULL CHECK (type IN ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'))
);

INSERT INTO ledger_accounts (code, name, type) VALUES
  ('1000', 'Cash at custodian',           'ASSET'),
  ('1100', 'Cash receivable from broker', 'ASSET'),
  ('1200', 'Securities at cost',          'ASSET'),
  ('2000', 'Cash payable to broker',      'LIABILITY'),
  ('3000', 'Opening equity',              'EQUITY'),
  ('4000', 'Realised trading P&L',        'INCOME'),
  ('5000', 'Commission expense',          'EXPENSE'),
  ('5100', 'Regulatory fee expense',      'EXPENSE');

CREATE TABLE allocations (
  id            UUID           PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id  UUID           NOT NULL REFERENCES executions (id),
  order_id      UUID           NOT NULL REFERENCES orders (id),
  account_id    TEXT           NOT NULL REFERENCES accounts (id),
  symbol        TEXT           NOT NULL,
  side          order_side     NOT NULL,
  quantity      NUMERIC(28,8)  NOT NULL CHECK (quantity > 0),
  price_micros  BIGINT         NOT NULL CHECK (price_micros > 0),
  allocated_at  TIMESTAMPTZ    NOT NULL DEFAULT now()
);

CREATE INDEX allocations_order_idx ON allocations (order_id);
CREATE INDEX allocations_account_idx ON allocations (account_id);

CREATE TABLE positions (
  account_id       TEXT           NOT NULL REFERENCES accounts (id),
  symbol           TEXT           NOT NULL,
  quantity         NUMERIC(28,8)  NOT NULL DEFAULT 0,
  avg_cost_micros  BIGINT         NOT NULL DEFAULT 0 CHECK (avg_cost_micros >= 0),
  -- Optimistic concurrency, as on orders: every write asserts the version it read.
  version          INTEGER        NOT NULL DEFAULT 1,
  updated_at       TIMESTAMPTZ    NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, symbol)
);

CREATE TABLE journal_entries (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- What the entry records, e.g. ('TRADE', <execution id>) or ('REVERSAL', <entry id>).
  -- Unique together, so retrying a posting cannot book it twice.
  reference_type  TEXT         NOT NULL CHECK (reference_type IN ('TRADE', 'FEE', 'SETTLEMENT', 'FUNDING', 'REVERSAL')),
  reference_id    TEXT         NOT NULL,
  description     TEXT         NOT NULL,
  posted_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT journal_entry_reference_unique UNIQUE (reference_type, reference_id)
);

CREATE TABLE journal_lines (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No ON DELETE CASCADE: entries are never deleted (see the trigger below), and a cascade
  -- would be a way to erase posted lines by deleting their header.
  entry_id      UUID         NOT NULL REFERENCES journal_entries (id),
  account_id    TEXT         NOT NULL REFERENCES accounts (id),
  ledger_code   TEXT         NOT NULL REFERENCES ledger_accounts (code),
  debit_cents   BIGINT       NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents  BIGINT       NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  CONSTRAINT debit_or_credit_positive CHECK (debit_cents > 0 OR credit_cents > 0),
  CONSTRAINT not_both_debit_and_credit CHECK (debit_cents = 0 OR credit_cents = 0)
);

CREATE INDEX journal_lines_entry_idx ON journal_lines (entry_id);
CREATE INDEX journal_lines_account_idx ON journal_lines (account_id, ledger_code);

-- Rule 1: an entry balances, and has at least two lines. Deferred to COMMIT, because lines
-- are inserted one at a time and the entry only balances once the last one is in.
CREATE FUNCTION journal_entry_must_balance() RETURNS trigger AS $$
DECLARE
  -- Fired from both tables: a line names its entry in entry_id, an entry is its own id.
  entry UUID := COALESCE((to_jsonb(NEW) ->> 'entry_id')::uuid, NEW.id);
  line_count INTEGER;
  debits BIGINT;
  credits BIGINT;
BEGIN
  SELECT count(*), COALESCE(sum(debit_cents), 0), COALESCE(sum(credit_cents), 0)
    INTO line_count, debits, credits
    FROM journal_lines
   WHERE entry_id = entry;

  IF line_count < 2 THEN
    RAISE EXCEPTION 'journal entry % has % line(s); an entry needs at least two', entry, line_count
      USING ERRCODE = 'check_violation';
  END IF;
  IF debits <> credits THEN
    RAISE EXCEPTION 'journal entry % does not balance: debits % <> credits %', entry, debits, credits
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER journal_lines_balance
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_must_balance();

-- Catches an entry header committed with no lines at all, which the trigger above never sees.
CREATE CONSTRAINT TRIGGER journal_entries_balance
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION journal_entry_must_balance();

-- Rule 2: posted means permanent.
CREATE FUNCTION journal_is_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: post a REVERSAL entry instead of % on it', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER journal_entries_append_only
  BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_is_append_only();

CREATE TRIGGER journal_lines_append_only
  BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_is_append_only();

CREATE TRIGGER journal_entries_no_truncate
  BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION journal_is_append_only();

CREATE TRIGGER journal_lines_no_truncate
  BEFORE TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION journal_is_append_only();
