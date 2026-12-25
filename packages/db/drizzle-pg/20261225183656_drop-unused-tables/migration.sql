-- tedix: destructive-reviewed Work-Item: 505b3df2-c8f4-4860-92b6-281b33363305
-- Drops eleven tables that no code reads or writes, with the triggers and
-- functions that exist only for them. A table that is already gone is
-- skipped. A table that holds a row stops the migration, and nothing is
-- dropped.
DO $$
DECLARE
	target text;
	has_rows boolean;
BEGIN
	PERFORM set_config('lock_timeout', '5s', true);

	-- These triggers update learning_interaction_org_summaries on every ledger
	-- write. They go first: the lock waits for writes in flight, so none can
	-- reach the summary table after it is dropped.
	DROP TRIGGER IF EXISTS learning_interaction_org_summary_insert_or_delete
		ON public.learning_interaction_events;
	DROP TRIGGER IF EXISTS learning_interaction_org_summary_update
		ON public.learning_interaction_events;

	-- tedi_plugin_events and tedi_plugin_installs reference tedi_plugins, so
	-- they come before it. No other table references any of these.
	FOREACH target IN ARRAY ARRAY[
		'public.token_exchange_grants',
		'public.learning_interaction_org_summaries',
		'public.release_locks',
		'public.tedi_plugin_events',
		'public.tedi_plugin_installs',
		'public.tedi_plugins',
		'public.tedi_tasks',
		'public.work_approval_executions',
		'public.work_case_dependencies',
		'public.work_item_projections',
		-- Partitioned: the count covers every partition and the drop removes them.
		'kernel_archive_pilot.kernel_runtime_events'
	]
	LOOP
		IF to_regclass(target) IS NULL THEN
			CONTINUE;
		END IF;
		EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', target);
		EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', target) INTO has_rows;
		IF has_rows THEN
			RAISE EXCEPTION 'Cannot drop % while it contains rows', target;
		END IF;
		EXECUTE format('DROP TABLE %s', target);
	END LOOP;

	DROP FUNCTION IF EXISTS public.track_learning_interaction_org_summary();
	DROP FUNCTION IF EXISTS public.apply_learning_interaction_org_summary_delta(
		public.learning_interaction_events, integer
	);
	-- The trigger on work_case_dependencies went with its table.
	DROP FUNCTION IF EXISTS public.enforce_work_case_dependency();

	-- The schema goes only when the rehearsal table was all it held.
	IF to_regnamespace('kernel_archive_pilot') IS NOT NULL THEN
		IF EXISTS (
			SELECT 1 FROM pg_class
			WHERE relnamespace = to_regnamespace('kernel_archive_pilot')
			UNION ALL
			SELECT 1 FROM pg_proc
			WHERE pronamespace = to_regnamespace('kernel_archive_pilot')
		) THEN
			RAISE NOTICE 'kernel_archive_pilot still holds other objects; schema kept';
		ELSE
			DROP SCHEMA kernel_archive_pilot;
		END IF;
	END IF;
END;
$$;
