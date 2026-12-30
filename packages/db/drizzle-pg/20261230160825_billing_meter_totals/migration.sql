CREATE TABLE "billing_meter_background_hours" (
	"organization_id" text,
	"hour" text,
	"starts" bigint NOT NULL,
	CONSTRAINT "billing_meter_background_hours_pkey" PRIMARY KEY("organization_id","hour")
);
--> statement-breakpoint
CREATE TABLE "billing_meter_storage" (
	"organization_id" text,
	"source" text,
	"bytes" bigint NOT NULL,
	CONSTRAINT "billing_meter_storage_pkey" PRIMARY KEY("organization_id","source")
);
--> statement-breakpoint
CREATE TABLE "billing_meter_skill_run_storage" (
	"run_id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"bytes" bigint NOT NULL
);
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

CREATE FUNCTION billing_meter_storage_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
	old_bytes bigint;
	new_bytes bigint;
BEGIN
	IF TG_TABLE_NAME = 'tedi_artifacts' THEN
		old_bytes := OLD.size_bytes;
		new_bytes := NEW.size_bytes;
	ELSIF TG_TABLE_NAME = 'workspace_output_index' THEN
		old_bytes := OLD.content_bytes;
		new_bytes := NEW.content_bytes;
	ELSIF TG_TABLE_NAME = 'kernel_tool_results' THEN
		old_bytes := CASE WHEN OLD.evicted_at IS NULL THEN OLD.byte_size END;
		new_bytes := CASE WHEN NEW.evicted_at IS NULL THEN NEW.byte_size END;
	ELSE
		old_bytes := OLD.bytes;
		new_bytes := NEW.bytes;
	END IF;

	INSERT INTO billing_meter_storage AS totals (organization_id, source, bytes)
	SELECT delta.organization_id, TG_TABLE_NAME, sum(delta.bytes)
	FROM (VALUES (OLD.organization_id, -old_bytes), (NEW.organization_id, new_bytes))
		AS delta(organization_id, bytes)
	-- When the organization itself is being deleted, its counters cascade.
	JOIN organizations ON organizations.id = delta.organization_id
	WHERE delta.bytes <> 0
	GROUP BY delta.organization_id
	HAVING sum(delta.bytes) <> 0
	ORDER BY delta.organization_id
	ON CONFLICT (organization_id, source) DO UPDATE SET bytes = totals.bytes + excluded.bytes;
	RETURN NULL;
END;
$$;

CREATE FUNCTION billing_meter_skill_artifact_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO billing_meter_skill_run_storage AS totals (run_id, organization_id, bytes)
	SELECT runs.id, runs.organization_id, delta.bytes
	FROM (
		SELECT run_id, sum(bytes) AS bytes
		FROM (VALUES (OLD.run_id, -OLD.size_bytes), (NEW.run_id, NEW.size_bytes)) AS changes(run_id, bytes)
		GROUP BY run_id
		HAVING sum(bytes) <> 0
	) AS delta
	-- Lock against owner changes. On cascading run deletion the run is
	-- already gone, and deletion of the per-run subtotal handles the delta.
	JOIN skill_runs AS runs ON runs.id = delta.run_id
	ORDER BY runs.id
	FOR NO KEY UPDATE OF runs
	ON CONFLICT (run_id) DO UPDATE SET bytes = totals.bytes + excluded.bytes;
	RETURN NULL;
END;
$$;

CREATE FUNCTION billing_meter_skill_run_move() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	UPDATE billing_meter_skill_run_storage
	SET organization_id = NEW.organization_id
	WHERE run_id = NEW.id;
	RETURN NULL;
END;
$$;

CREATE FUNCTION billing_meter_background_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO billing_meter_background_hours AS totals (organization_id, hour, starts)
	SELECT delta.organization_id, left(delta.created_at, 13), sum(delta.starts)
	FROM (VALUES
		(OLD.organization_id, OLD.created_at, OLD.source_kind, -1),
		(NEW.organization_id, NEW.created_at, NEW.source_kind, 1)
	) AS delta(organization_id, created_at, source_kind, starts)
	JOIN organizations ON organizations.id = delta.organization_id
	WHERE delta.source_kind IN ('skill_workflow', 'workflow', 'system')
	GROUP BY delta.organization_id, left(delta.created_at, 13)
	HAVING sum(delta.starts) <> 0
	ORDER BY delta.organization_id, left(delta.created_at, 13)
	ON CONFLICT (organization_id, hour) DO UPDATE SET starts = totals.starts + excluded.starts;
	RETURN NULL;
END;
$$;

-- Freeze source writes from the backfill snapshot until the triggers are live.
-- Ordinary reads remain available. Fail quickly if a writer holds a lock.
LOCK TABLE kernel_tool_results, runtime_submissions, skill_run_artifacts,
	skill_runs, tedi_artifacts, workspace_output_index IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO billing_meter_background_hours (organization_id, hour, starts)
SELECT organization_id, left(created_at, 13), count(*)
FROM runtime_submissions
WHERE source_kind IN ('skill_workflow', 'workflow', 'system')
GROUP BY organization_id, left(created_at, 13);

INSERT INTO billing_meter_skill_run_storage (run_id, organization_id, bytes)
SELECT artifacts.run_id, runs.organization_id, sum(artifacts.size_bytes)
FROM skill_run_artifacts AS artifacts
JOIN skill_runs AS runs ON runs.id = artifacts.run_id
GROUP BY artifacts.run_id, runs.organization_id
HAVING sum(artifacts.size_bytes) <> 0;

INSERT INTO billing_meter_storage (organization_id, source, bytes)
SELECT organization_id, 'tedi_artifacts', sum(size_bytes)
FROM tedi_artifacts GROUP BY organization_id HAVING sum(size_bytes) <> 0
UNION ALL
SELECT organization_id, 'kernel_tool_results', sum(byte_size)
FROM kernel_tool_results WHERE evicted_at IS NULL
GROUP BY organization_id HAVING sum(byte_size) <> 0
UNION ALL
SELECT organization_id, 'billing_meter_skill_run_storage', sum(bytes)
FROM billing_meter_skill_run_storage GROUP BY organization_id HAVING sum(bytes) <> 0
UNION ALL
SELECT organization_id, 'workspace_output_index', sum(content_bytes)
FROM workspace_output_index GROUP BY organization_id HAVING sum(content_bytes) <> 0;

ALTER TABLE "billing_meter_background_hours" ADD CONSTRAINT "billing_meter_background_hours_szzp5apNZGoB_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
ALTER TABLE "billing_meter_storage" ADD CONSTRAINT "billing_meter_storage_organization_id_organizations_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
ALTER TABLE "billing_meter_skill_run_storage" ADD CONSTRAINT "billing_meter_skill_run_storage_run_id_skill_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "skill_runs"("id") ON DELETE CASCADE;

CREATE TRIGGER billing_meter_storage_change
AFTER INSERT OR DELETE OR UPDATE OF organization_id, size_bytes ON tedi_artifacts
FOR EACH ROW EXECUTE FUNCTION billing_meter_storage_change();
CREATE TRIGGER billing_meter_storage_change
AFTER INSERT OR DELETE OR UPDATE OF organization_id, byte_size, evicted_at ON kernel_tool_results
FOR EACH ROW EXECUTE FUNCTION billing_meter_storage_change();
CREATE TRIGGER billing_meter_storage_change
AFTER INSERT OR DELETE OR UPDATE OF organization_id, content_bytes ON workspace_output_index
FOR EACH ROW EXECUTE FUNCTION billing_meter_storage_change();
CREATE TRIGGER billing_meter_storage_change
AFTER INSERT OR DELETE OR UPDATE OF organization_id, bytes ON billing_meter_skill_run_storage
FOR EACH ROW EXECUTE FUNCTION billing_meter_storage_change();
CREATE TRIGGER billing_meter_skill_artifact_change
AFTER INSERT OR DELETE OR UPDATE OF run_id, size_bytes ON skill_run_artifacts
FOR EACH ROW EXECUTE FUNCTION billing_meter_skill_artifact_change();
CREATE TRIGGER billing_meter_skill_run_move
AFTER UPDATE OF organization_id ON skill_runs
FOR EACH ROW WHEN (OLD.organization_id IS DISTINCT FROM NEW.organization_id)
EXECUTE FUNCTION billing_meter_skill_run_move();
CREATE TRIGGER billing_meter_background_change
AFTER INSERT OR DELETE OR UPDATE OF organization_id, created_at, source_kind ON runtime_submissions
FOR EACH ROW EXECUTE FUNCTION billing_meter_background_change();
