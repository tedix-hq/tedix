-- Attach rollback change capture at the D1 to Postgres switch.
-- Run after the final delta copy and before CORE_STORE=postgres takes traffic.
-- Every later insert, update and delete in the core schemas (public and
-- catalog) is recorded in cutover_changes for replay into D1 on rollback.
-- Safe to run again: CREATE OR REPLACE TRIGGER takes ShareRowExclusiveLock
-- instead of AccessExclusiveLock, and tables are visited in deterministic
-- schema/name order. Partitions inherit the trigger from their partitioned
-- parent, so they are skipped here.
-- Against live traffic, prefer apps/core-copy POST /capture, which updates
-- one table per transaction with a bounded lock_timeout.
DO $attach$
DECLARE
	target regclass;
BEGIN
	FOR target IN
		SELECT c.oid::regclass
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname IN ('public', 'catalog')
			AND c.relkind IN ('r', 'p')
			AND NOT c.relispartition
			AND c.relname NOT IN ('cutover_changes', 'core_copy_migrations')
		ORDER BY n.nspname, c.relname
	LOOP
		EXECUTE format(
			'CREATE OR REPLACE TRIGGER cutover_capture AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION cutover_capture()',
			target
		);
	END LOOP;
END;
$attach$;
