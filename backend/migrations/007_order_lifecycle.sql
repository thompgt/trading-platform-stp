-- Orders that can be cancelled, amended, partly filled and expired.
ALTER TYPE order_status ADD VALUE 'EXPIRED';

ALTER TABLE orders
  -- When an unfilled DAY order lapses: the close of its session. NULL for the other kinds.
  ADD COLUMN expires_at     TIMESTAMPTZ,
  -- Cash the whole order ties up, as pre-trade risk judged it. What is still held is this
  -- times the unfilled share, so a partly filled order releases it as it goes.
  ADD COLUMN reserved_cents BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cents >= 0),
  -- The tax lots a sale should take first, in order. NULL means oldest first.
  ADD COLUMN lot_ids        UUID[];

UPDATE orders SET reserved_cents = ceil(quantity * limit_price / 10000.0)
 WHERE side = 'BUY' AND limit_price IS NOT NULL AND status IN ('WORKING', 'PARTIALLY_FILLED');
-- DAY orders left resting from before they could expire lapse at the first sweep.
UPDATE orders SET expires_at = created_at + interval '1 day'
 WHERE time_in_force = 'DAY' AND status IN ('WORKING', 'PARTIALLY_FILLED');

ALTER TABLE executions
  -- The market bar the fill traded against, whose volume it used up. NULL when none is published.
  ADD COLUMN bar_ts           TIMESTAMPTZ,
  -- The part of fee_cents that is SEC and FINRA fees; the rest is commission.
  ADD COLUMN regulatory_cents BIGINT NOT NULL DEFAULT 0 CHECK (regulatory_cents >= 0),
  ADD CONSTRAINT regulatory_is_part_of_the_fee CHECK (regulatory_cents <= fee_cents);
