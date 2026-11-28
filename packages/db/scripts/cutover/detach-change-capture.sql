-- Detach rollback change capture once D1 rollback is no longer needed, or
-- before a fresh copy into Postgres. Leaves cutover_changes and its rows in
-- place. Safe to run again: only existing cutover_capture triggers are dropped,
-- in deterministic schema/name order.
-- Note: running this DO block directly holds AccessExclusiveLock across all
-- tables in one transaction and can deadlock with live traffic; against live
-- traffic use apps/core-copy POST /capture ({"action":"detach"}), which drops
-- one trigger per transaction with a bounded lock_timeout.
DO $detach$
DECLARE
	target regclass;
BEGIN
	FOR target IN
		SELECT t.tgrelid::regclass
		FROM pg_trigger t
		JOIN pg_class c ON c.oid = t.tgrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE t.tgname = 'cutover_capture'
			AND NOT t.tgisinternal
			AND NOT c.relispartition
		ORDER BY n.nspname, c.relname
	LOOP
		EXECUTE format('DROP TRIGGER IF EXISTS cutover_capture ON %s', target);
	END LOOP;
END;
$detach$;
