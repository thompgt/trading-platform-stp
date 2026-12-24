-- Books that carry tax lots, contracts, dividends and next-day settlement.

ALTER TABLE accounts
  -- 0 settles a trade as it fills; 1 is the T+1 of US securities.
  ADD COLUMN settlement_days SMALLINT NOT NULL DEFAULT 0 CHECK (settlement_days IN (0, 1));

INSERT INTO ledger_accounts (code, name, type) VALUES
  ('1250', 'Option premium, net',        'ASSET'),
  ('3100', 'Deposits and withdrawals',   'EQUITY'),
  ('4100', 'Futures and contract P&L',   'INCOME'),
  ('4200', 'Dividend income',            'INCOME');

ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_reference_type_check;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_reference_type_check CHECK (reference_type IN
  ('TRADE', 'FEE', 'SETTLEMENT', 'FUNDING', 'REVERSAL', 'DIVIDEND', 'CORPORATE_ACTION', 'VARIATION', 'EXPIRY'));

-- A written option is a negative position, and its cost is the premium received.
ALTER TABLE positions DROP CONSTRAINT positions_cost_cents_check;

ALTER TABLE settlements
  ADD COLUMN trade_date DATE,
  ADD COLUMN settle_on  DATE,
  -- The trade is in the books, whether or not the cash has moved yet.
  ADD COLUMN booked     BOOLEAN NOT NULL DEFAULT false,
  DROP CONSTRAINT settlements_status_check,
  DROP CONSTRAINT settled_means_posted,
  -- Negative when the fees on a sale come to more than its proceeds.
  DROP CONSTRAINT settlements_net_cash_cents_check;
UPDATE settlements SET booked = (status = 'SETTLED'),
                       trade_date = (created_at AT TIME ZONE 'America/New_York')::date,
                       settle_on = (created_at AT TIME ZONE 'America/New_York')::date;
ALTER TABLE settlements
  ALTER COLUMN trade_date SET NOT NULL,
  ALTER COLUMN settle_on SET NOT NULL,
  ADD CONSTRAINT settlements_status_check CHECK (status IN ('PENDING', 'SETTLED', 'FAILED')),
  ADD CONSTRAINT settled_has_a_time CHECK ((status = 'SETTLED') = (settled_at IS NOT NULL)),
  ADD CONSTRAINT only_booked_trades_settle CHECK (booked OR status = 'FAILED');
CREATE INDEX settlements_due_idx ON settlements (settle_on) WHERE status = 'PENDING';

-- What was bought, when and for how much, until it is sold. Quantities and costs are signed
-- like the position: a written option's lot is negative on both.
CREATE TABLE tax_lots (
  id              UUID           PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      TEXT           NOT NULL REFERENCES accounts (id),
  symbol          TEXT           NOT NULL,
  execution_id    UUID           REFERENCES executions (id),
  opened_on       DATE           NOT NULL,
  quantity        NUMERIC(28,8)  NOT NULL CHECK (quantity <> 0),
  remaining       NUMERIC(28,8)  NOT NULL,
  -- Cost and purchase fees of what remains.
  cost_cents      BIGINT         NOT NULL,
  fee_cents       BIGINT         NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
  created_at      TIMESTAMPTZ    NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT remaining_within_quantity CHECK (remaining * quantity >= 0 AND abs(remaining) <= abs(quantity))
);
CREATE INDEX tax_lots_account_idx ON tax_lots (account_id, symbol, opened_on);

-- Each time shares left a lot: the rows of a capital gains report.
CREATE TABLE lot_closures (
  id              UUID           PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id          UUID           NOT NULL REFERENCES tax_lots (id),
  execution_id    UUID           REFERENCES executions (id),
  reason          TEXT           NOT NULL CHECK (reason IN ('TRADE', 'EXPIRY', 'CASH_IN_LIEU')),
  closed_on       DATE           NOT NULL,
  quantity        NUMERIC(28,8)  NOT NULL CHECK (quantity > 0),
  proceeds_cents  BIGINT         NOT NULL,
  cost_cents      BIGINT         NOT NULL,
  -- Fees of both the purchase and the sale, which the tax basis includes and the books expense.
  fee_cents       BIGINT         NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ    NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX lot_closures_lot_idx ON lot_closures (lot_id);

-- Every change to a position, so the holding on any past day can be worked out.
CREATE TABLE position_movements (
  id            BIGINT         GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id    TEXT           NOT NULL REFERENCES accounts (id),
  symbol        TEXT           NOT NULL,
  quantity      NUMERIC(28,8)  NOT NULL,
  effective_on  DATE           NOT NULL,
  kind          TEXT           NOT NULL CHECK (kind IN ('TRADE', 'SPLIT', 'EXPIRY')),
  reference_id  TEXT           NOT NULL,
  CONSTRAINT movement_recorded_once UNIQUE (kind, reference_id, account_id, symbol)
);
CREATE INDEX position_movements_symbol_idx ON position_movements (symbol, account_id, effective_on);

INSERT INTO position_movements (account_id, symbol, quantity, effective_on, kind, reference_id)
SELECT s.account_id, o.symbol, CASE o.side WHEN 'BUY' THEN e.quantity ELSE -e.quantity END, s.trade_date, 'TRADE', e.id::text
  FROM settlements s JOIN executions e ON e.id = s.execution_id JOIN orders o ON o.id = e.order_id
 WHERE s.booked;
-- Positions were kept at average cost until now, so each starts as one lot dated from its first purchase.
INSERT INTO tax_lots (account_id, symbol, opened_on, quantity, remaining, cost_cents)
SELECT p.account_id, p.symbol,
       COALESCE((SELECT min(m.effective_on) FROM position_movements m
                  WHERE m.account_id = p.account_id AND m.symbol = p.symbol), p.updated_at::date),
       p.quantity, p.quantity, p.cost_cents
  FROM positions p WHERE p.quantity <> 0;

CREATE TABLE corporate_actions (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol         TEXT         NOT NULL REFERENCES instruments (symbol),
  action_type    TEXT         NOT NULL CHECK (action_type IN ('SPLIT', 'DIVIDEND')),
  ex_date        DATE         NOT NULL,
  -- A 4-for-1 split is 4/1.
  numerator      NUMERIC(18,8) CHECK (numerator > 0),
  denominator    NUMERIC(18,8) CHECK (denominator > 0),
  -- Per share as it was paid, before any later split.
  amount_micros  BIGINT       CHECK (amount_micros > 0),
  -- Set once a split has been applied to the contracts written on the symbol.
  contracts_adjusted_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT corporate_action_once UNIQUE (symbol, action_type, ex_date),
  CONSTRAINT corporate_action_terms CHECK (
    CASE action_type WHEN 'SPLIT' THEN numerator IS NOT NULL AND denominator IS NOT NULL
                     ELSE amount_micros IS NOT NULL END)
);

CREATE TABLE corporate_action_applications (
  action_id    UUID           NOT NULL REFERENCES corporate_actions (id),
  account_id   TEXT           NOT NULL REFERENCES accounts (id),
  -- Shares held when the action took effect.
  quantity     NUMERIC(28,8)  NOT NULL,
  cash_cents   BIGINT         NOT NULL DEFAULT 0,
  applied_at   TIMESTAMPTZ    NOT NULL DEFAULT now(),
  PRIMARY KEY (action_id, account_id)
);
