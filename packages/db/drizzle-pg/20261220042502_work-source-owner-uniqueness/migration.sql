-- The migration runner executes breakpoints separately. Keep the guard and
-- all four indexes in one statement so failure leaves the prior schema intact.
DO $migration$
BEGIN
	PERFORM set_config('lock_timeout', '2s', true);
	LOCK TABLE public.work_item_sources IN SHARE ROW EXCLUSIVE MODE;

	IF EXISTS (
		SELECT 1
		FROM public.work_item_sources
		GROUP BY org_id, provider, external_id, project_id, work_item_id
		HAVING count(*) > 1
	) THEN
		RAISE EXCEPTION USING
			ERRCODE = '23505',
			CONSTRAINT = 'work_item_source_duplicates',
			MESSAGE = 'Work source owner tuples contain duplicates',
			HINT = 'Run the read-only pg-work-item-source-duplicates.sql preflight and review the groups before retrying.';
	END IF;

	CREATE UNIQUE INDEX "uniq_work_item_source_owner_external_both" ON public."work_item_sources" ("org_id","provider","external_id","project_id","work_item_id") WHERE "project_id" IS NOT NULL AND "work_item_id" IS NOT NULL;
	CREATE UNIQUE INDEX "uniq_work_item_source_owner_external_project" ON public."work_item_sources" ("org_id","provider","external_id","project_id") WHERE "project_id" IS NOT NULL AND "work_item_id" IS NULL;
	CREATE UNIQUE INDEX "uniq_work_item_source_owner_external_work_item" ON public."work_item_sources" ("org_id","provider","external_id","work_item_id") WHERE "project_id" IS NULL AND "work_item_id" IS NOT NULL;
	CREATE UNIQUE INDEX "uniq_work_item_source_owner_external_orphan" ON public."work_item_sources" ("org_id","provider","external_id") WHERE "project_id" IS NULL AND "work_item_id" IS NULL;
END;
$migration$;
