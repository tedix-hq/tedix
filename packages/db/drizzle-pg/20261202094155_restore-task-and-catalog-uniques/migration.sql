-- Cleanup and enforcement must commit together. The schema runner executes
-- each breakpoint separately, so keep this migration in one statement.
DO $migration$
DECLARE
	task_groups bigint;
	task_repeats bigint;
	ambiguous_tasks bigint;
	slug_groups bigint;
	slug_repeats bigint;
	ambiguous_slugs bigint;
	duplicate record;
	suffix bigint;
	candidate text;
BEGIN
	PERFORM set_config('lock_timeout', '2s', true);
	LOCK TABLE public.mcp_tasks, catalog.app_catalog, public.apps IN SHARE ROW EXCLUSIVE MODE;

	WITH repeated AS (
		SELECT task_id, count(*) AS repeats
		FROM public.mcp_tasks GROUP BY task_id HAVING count(*) > 1
	)
	SELECT count(*), coalesce(sum(repeats - 1), 0), count(*) FILTER (WHERE (
		SELECT count(DISTINCT (to_jsonb(task) - ARRAY['id', 'created_at', 'updated_at', 'expires_at']))
		FROM public.mcp_tasks AS task WHERE task.task_id = repeated.task_id
	) > 1)
	INTO task_groups, task_repeats, ambiguous_tasks
	FROM repeated;

	WITH repeated AS (
		SELECT slug, count(*) AS repeats
		FROM catalog.app_catalog WHERE slug IS NOT NULL GROUP BY slug HAVING count(*) > 1
	)
	SELECT count(*), coalesce(sum(repeats - 1), 0), count(*) FILTER (WHERE (
		SELECT count(*) FROM catalog.app_catalog AS entry
		WHERE entry.slug = repeated.slug AND EXISTS (
			SELECT FROM public.apps WHERE catalog_app_id = entry.id
		)
	) > 1)
	INTO slug_groups, slug_repeats, ambiguous_slugs
	FROM repeated;

	RAISE NOTICE 'mcp_tasks: % repeated task IDs, % extra rows, % conflicting groups; app_catalog: % repeated slugs, % extra rows, % groups with multiple app-backed rows',
		task_groups, task_repeats, ambiguous_tasks, slug_groups, slug_repeats, ambiguous_slugs;

	IF ambiguous_tasks > 0 OR ambiguous_slugs > 0 THEN
		RAISE EXCEPTION 'Duplicate ownership needs review: % conflicting MCP task groups and % catalog slug groups with multiple app-backed rows',
			ambiguous_tasks, ambiguous_slugs;
	END IF;

	IF task_repeats > 0 THEN
		-- Equivalent tasks agree on ownership, routing, workflow and state.
		-- Keep the longest expiry, treating NULL as no expiry.
		WITH ranked AS (
			SELECT id, row_number() OVER (
				PARTITION BY task_id ORDER BY expires_at DESC NULLS FIRST, created_at, id
			) AS position
			FROM public.mcp_tasks
		)
		DELETE FROM public.mcp_tasks AS task
		USING ranked
		WHERE task.id = ranked.id AND ranked.position > 1;
	END IF;

	IF slug_repeats > 0 THEN
		-- Preserve the app-backed holder, or the public lookup's oldest holder.
		-- Update only the slug. References by catalog row ID keep resolving.
		FOR duplicate IN
			SELECT id, slug FROM (
				SELECT id, slug, row_number() OVER (
					PARTITION BY slug ORDER BY EXISTS (
						SELECT FROM public.apps WHERE catalog_app_id = entry.id
					) DESC, created_at, id
				) AS position
				FROM catalog.app_catalog AS entry
				WHERE slug IS NOT NULL
			) AS ranked
			WHERE position > 1
			ORDER BY slug, position
		LOOP
			suffix := 2;
			LOOP
				candidate := coalesce(nullif(duplicate.slug, ''), 'app') || '-' || suffix;
				EXIT WHEN NOT EXISTS (SELECT FROM catalog.app_catalog WHERE slug = candidate);
				suffix := suffix + 1;
			END LOOP;
			UPDATE catalog.app_catalog SET slug = candidate WHERE id = duplicate.id;
		END LOOP;
	END IF;

	-- A retry after a committed migration but before the ledger write is safe.
	IF NOT EXISTS (
		SELECT FROM pg_constraint WHERE conrelid = 'public.mcp_tasks'::regclass
			AND conname = 'mcp_tasks_task_id_key' AND pg_get_constraintdef(oid) = 'UNIQUE (task_id)'
	) THEN
		ALTER TABLE public.mcp_tasks ADD CONSTRAINT mcp_tasks_task_id_key UNIQUE (task_id);
	END IF;
	IF NOT EXISTS (
		SELECT FROM pg_constraint WHERE conrelid = 'catalog.app_catalog'::regclass
			AND conname = 'app_catalog_slug_key' AND pg_get_constraintdef(oid) = 'UNIQUE (slug)'
	) THEN
		ALTER TABLE catalog.app_catalog ADD CONSTRAINT app_catalog_slug_key UNIQUE (slug);
	END IF;
END
$migration$;
