-- Cleanup and enforcement must commit together. The schema runner executes
-- each breakpoint separately, so keep this migration in one statement.
DO $migration$
DECLARE
	task_groups bigint;
	task_repeats bigint;
	conflicting_tasks bigint;
	deleted_tasks bigint := 0;
	rekeyed_tasks bigint := 0;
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
	INTO task_groups, task_repeats, conflicting_tasks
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
		task_groups, task_repeats, conflicting_tasks, slug_groups, slug_repeats, ambiguous_slugs;

	IF ambiguous_slugs > 0 THEN
		RAISE EXCEPTION 'Duplicate ownership needs review: % catalog slug groups with multiple app-backed rows',
			ambiguous_slugs;
	END IF;

	IF task_repeats > 0 THEN
		-- MCP Tasks are short-lived, so one row per task ID keeps the latest
		-- state: an unexpired row first, then the newest update, then the
		-- longest expiry (NULL is no expiry). Timestamps mix ISO and SQL text,
		-- so compare them at second precision and treat other text as unknown
		-- (all are written in UTC).
		WITH normalized AS (
			SELECT task.*,
				replace(substring(task.updated_at FROM '^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?'), 'T', ' ')::timestamp
					AS updated_time,
				replace(substring(task.expires_at FROM '^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?'), 'T', ' ')::timestamp
					AS expires_time
			FROM public.mcp_tasks AS task
			WHERE task.task_id IN (
				SELECT task_id FROM public.mcp_tasks GROUP BY task_id HAVING count(*) > 1
			)
		), ranked AS (
			SELECT normalized.*,
				expires_time IS NOT NULL AND expires_time <= (now() AT TIME ZONE 'UTC') AS expired,
				row_number() OVER (
					PARTITION BY task_id ORDER BY
						expires_time IS NOT NULL AND expires_time <= (now() AT TIME ZONE 'UTC'),
						updated_time DESC NULLS LAST,
						expires_at IS NULL DESC, expires_time DESC NULLS LAST,
						created_at, id
				) AS position
			FROM normalized
		), decided AS (
			SELECT loser.id, loser.task_id,
				-- A stale copy of the kept task, an expired row or a finished row
				-- is removed. A live row owned by a different organization, app or
				-- user keeps its data under a task ID no caller can reach, so it
				-- stays available for review.
				loser.expired
					OR loser.status IN ('completed', 'cancelled', 'failed')
					OR (loser.org_id = keeper.org_id AND loser.app_id = keeper.app_id
						AND loser.subject_user_id IS NOT DISTINCT FROM keeper.subject_user_id)
					AS remove
			FROM ranked AS loser
			JOIN ranked AS keeper ON keeper.task_id = loser.task_id AND keeper.position = 1
			WHERE loser.position > 1
		), deleted AS (
			DELETE FROM public.mcp_tasks AS task
			USING decided
			WHERE task.id = decided.id AND decided.remove
			RETURNING task.id
		), rekeyed AS (
			UPDATE public.mcp_tasks AS task
			SET task_id = decided.task_id || ':duplicate:' || decided.id
			FROM decided
			WHERE task.id = decided.id AND NOT decided.remove
			RETURNING task.id
		)
		SELECT (SELECT count(*) FROM deleted), (SELECT count(*) FROM rekeyed)
		INTO deleted_tasks, rekeyed_tasks;
	END IF;

	RAISE NOTICE 'mcp_tasks: deleted % duplicate rows, re-keyed % live rows owned by another organization, app or user',
		deleted_tasks, rekeyed_tasks;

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
