-- 001 promised that order events and fills are only ever added to. Now the database keeps that
-- promise itself, as it already does for the journal, instead of trusting every caller.
CREATE FUNCTION order_history_is_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER order_events_append_only BEFORE UPDATE OR DELETE ON order_events
  FOR EACH ROW EXECUTE FUNCTION order_history_is_append_only();
CREATE TRIGGER order_events_no_truncate BEFORE TRUNCATE ON order_events
  FOR EACH STATEMENT EXECUTE FUNCTION order_history_is_append_only();
CREATE TRIGGER executions_append_only BEFORE UPDATE OR DELETE ON executions
  FOR EACH ROW EXECUTE FUNCTION order_history_is_append_only();
CREATE TRIGGER executions_no_truncate BEFORE TRUNCATE ON executions
  FOR EACH STATEMENT EXECUTE FUNCTION order_history_is_append_only();
