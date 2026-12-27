-- tedix: destructive-reviewed Work-Item: 1a1807c8-178e-4f53-9883-32905801f85a
-- Drops the shared table of old computer calls. Each organization's own store
-- has kept them since 25 December 2026, and no code reads or writes this copy.
-- The owner approved dropping exactly 5016 rows. An installation that never
-- filled the table has none. Any other count stops the migration, and nothing
-- is dropped.
DO $$
DECLARE
	found bigint;
BEGIN
	PERFORM set_config('lock_timeout', '5s', true);
	IF to_regclass('public.machine_tool_calls') IS NULL THEN
		RETURN;
	END IF;
	LOCK TABLE public.machine_tool_calls IN ACCESS EXCLUSIVE MODE;
	SELECT count(*) INTO found FROM public.machine_tool_calls;
	IF found NOT IN (0, 5016) THEN
		RAISE EXCEPTION 'Cannot drop machine_tool_calls: it holds % rows, not the approved 5016', found;
	END IF;
	DROP TABLE public.machine_tool_calls;
END;
$$;
