SET LOCAL lock_timeout = '2s';
ALTER TABLE "work_items" ADD COLUMN "workspace_id" text;--> statement-breakpoint
-- Workers on the previous revision can still create tasks during rollout.
CREATE FUNCTION work_items_file_legacy_workspace_task() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	NEW.workspace_id := substring(NEW.source_intent_id from '^workspace:([^:]+):task:');
	RETURN NEW;
END;
$$;
CREATE TRIGGER work_items_file_legacy_workspace_task
BEFORE INSERT ON work_items
FOR EACH ROW WHEN (NEW.workspace_id IS NULL AND NEW.source_intent_id LIKE 'workspace:%')
EXECUTE FUNCTION work_items_file_legacy_workspace_task();--> statement-breakpoint
UPDATE work_items
SET workspace_id = substring(source_intent_id from '^workspace:([^:]+):task:')
WHERE source_intent_id ~ '^workspace:[^:]+:task:';--> statement-breakpoint
CREATE INDEX "idx_work_items_org_workspace" ON "work_items" ("org_id","workspace_id") WHERE "workspace_id" IS NOT NULL;
