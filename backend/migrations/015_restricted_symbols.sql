-- Symbols the account holder has put off limits. Each row is one restriction, kept after it is lifted.
CREATE TABLE symbol_restrictions (
  id             BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  symbol         TEXT        NOT NULL,
  reason         TEXT        NOT NULL,
  restricted_by  TEXT        NOT NULL,
  restricted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  lifted_by      TEXT,
  lifted_at      TIMESTAMPTZ,
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL))
);
-- At most one in force per symbol.
CREATE UNIQUE INDEX symbol_restrictions_one_in_force ON symbol_restrictions (symbol) WHERE lifted_at IS NULL;
