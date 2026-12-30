-- What the market was quoting when an order arrived and when each part of it filled, so the cost
-- of trading can be measured. In micro-dollars; NULL on rows written before quotes existed.
ALTER TABLE orders
  -- The midpoint when the order was accepted: its arrival price.
  ADD COLUMN arrival_mid BIGINT CHECK (arrival_mid > 0);

ALTER TABLE executions
  ADD COLUMN quote_bid    BIGINT CHECK (quote_bid > 0),
  ADD COLUMN quote_ask    BIGINT,
  -- 'synthetic' while quotes are made up from the bars.
  ADD COLUMN quote_source TEXT,
  ADD CONSTRAINT quote_is_whole CHECK (num_nulls(quote_bid, quote_ask, quote_source) IN (0, 3)),
  ADD CONSTRAINT quote_not_crossed CHECK (quote_bid <= quote_ask);

-- Lets a reader ask for the fills recorded since it last looked.
CREATE INDEX executions_created_idx ON executions (created_at, id);
