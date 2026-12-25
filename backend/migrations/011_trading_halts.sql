-- The kill switch. Each row is one stop, kept after trading resumes.
CREATE TABLE trading_halts (
  id               BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reason           TEXT        NOT NULL,
  halted_by        TEXT        NOT NULL,
  halted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_orders INTEGER     NOT NULL,
  resumed_by       TEXT,
  resumed_at       TIMESTAMPTZ,
  CHECK ((resumed_at IS NULL) = (resumed_by IS NULL))
);
-- At most one in force.
CREATE UNIQUE INDEX trading_halts_one_in_force ON trading_halts ((true)) WHERE resumed_at IS NULL;
