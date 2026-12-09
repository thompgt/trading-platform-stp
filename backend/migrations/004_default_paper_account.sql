-- The account a fresh install trades on, so the order ticket works on first boot without an
-- account-management screen (there is none yet). Its starting capital is configuration, not
-- a journal entry: PAPER_STARTING_CASH in the backend environment.
INSERT INTO accounts (id, name) VALUES ('PAPER-001', 'Default paper trading account')
ON CONFLICT (id) DO NOTHING;
