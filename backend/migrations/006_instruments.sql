-- The instrument master: what each symbol is, so a typo is refused instead of traded and a
-- contract's terms live in one place. Fetching market data registers a symbol; derivatives are
-- added through the API with their terms.
CREATE TABLE instruments (
  symbol          TEXT           PRIMARY KEY,
  name            TEXT           NOT NULL,
  asset_class     TEXT           NOT NULL CHECK (asset_class IN
                    ('EQUITY', 'ETF', 'FUND', 'INDEX', 'FX', 'CRYPTO', 'OPTION', 'FUTURE', 'FORWARD', 'CFD')),
  currency        CHAR(3)        NOT NULL DEFAULT 'USD',
  exchange        TEXT,
  -- Units of the underlying per contract: 100 for a listed equity option, 50 for an ES future.
  multiplier      NUMERIC(18,8)  NOT NULL DEFAULT 1 CHECK (multiplier > 0),
  -- Whose bars price it. Its own, except a dated future priced off a continuous one (ES=F).
  price_symbol    TEXT           NOT NULL,
  underlying      TEXT           REFERENCES instruments (symbol),
  option_right    TEXT           CHECK (option_right IN ('CALL', 'PUT')),
  strike_micros   BIGINT         CHECK (strike_micros > 0),
  expires_on      DATE,
  -- Annualised. NULL means "measure it from the underlying's own prices".
  implied_vol     NUMERIC(8,6)   CHECK (implied_vol > 0),
  -- Initial margin as a share of notional, for contracts that are margined rather than paid for.
  margin_rate     NUMERIC(8,6)   CHECK (margin_rate > 0 AND margin_rate <= 1),
  status          TEXT           NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'EXPIRED')),
  listed_on       DATE           NOT NULL DEFAULT CURRENT_DATE,
  created_at      TIMESTAMPTZ    NOT NULL DEFAULT now(),

  CONSTRAINT option_terms_complete CHECK (
    (asset_class = 'OPTION') = (option_right IS NOT NULL AND strike_micros IS NOT NULL)),
  CONSTRAINT derivatives_name_their_underlying CHECK (
    asset_class NOT IN ('OPTION', 'FORWARD', 'CFD') OR underlying IS NOT NULL),
  CONSTRAINT dated_contracts_expire CHECK (
    asset_class NOT IN ('OPTION', 'FORWARD') OR expires_on IS NOT NULL),
  -- A FUTURE without a rate is a continuous series: a price source, not a contract.
  CONSTRAINT margined_contracts_have_a_rate CHECK (
    CASE WHEN asset_class IN ('FORWARD', 'CFD') THEN margin_rate IS NOT NULL
         ELSE asset_class = 'FUTURE' OR margin_rate IS NULL END)
);

CREATE INDEX instruments_underlying_idx ON instruments (underlying) WHERE underlying IS NOT NULL;

-- Whatever was already traded keeps working. Only shares could be traded before now.
INSERT INTO instruments (symbol, name, asset_class, price_symbol, listed_on)
SELECT symbol, symbol, 'EQUITY', symbol, min(created_at)::date
  FROM (SELECT symbol, created_at FROM orders UNION ALL SELECT symbol, updated_at FROM positions) traded
 GROUP BY symbol;
