-- Volume-weighted average price of the bar each fill traded on, so an order can be compared with
-- what the market paid. In micro-dollars. Estimated from the bar as (high + low + close) / 3, and
-- kept here because bars are restated after a split. NULL where no volume is published, for
-- contracts priced from a model, and on fills written before this column existed.
ALTER TABLE executions ADD COLUMN bar_vwap BIGINT CHECK (bar_vwap > 0);
