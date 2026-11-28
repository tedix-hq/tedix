CREATE UNIQUE INDEX IF NOT EXISTS "os_workspace_resources_provider_object_unique" ON "os_workspace_resources" ("workspace_id", "provider_id", "connection_scope", coalesce("personal_owner_user_id", ''), coalesce("connection_instance_id", ''), "resource_type", "provider_resource_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "os_workspace_resources_org_provider_object_status_idx" ON "os_workspace_resources" ("organization_id", "provider_id", "resource_type", "provider_resource_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_os_gadget_executions_inline_bodies" ON "os_gadget_executions" (coalesce("completed_at", "created_at")) WHERE "body_r2_key" IS NULL AND ("input" IS NOT NULL OR "output" IS NOT NULL) AND "status" IN ('completed', 'failed', 'canceled', 'denied');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_os_gadget_executions_org_workspace_environment_latest" ON "os_gadget_executions" ("organization_id", "workspace_id", "runtime_environment", "completed_at", "created_at");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION os_gadget_execution_commitment_wake() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE key text;
BEGIN
	IF NEW.status NOT IN ('failed', 'completed') OR NEW.completed_at IS NULL
		OR NOT pg_input_is_valid(NEW.completed_at, 'timestamp with time zone') THEN
		RETURN NULL;
	END IF;
	IF TG_OP = 'UPDATE' AND NEW.completed_at IS NOT DISTINCT FROM OLD.completed_at
		AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
		RETURN NULL;
	END IF;
	key := 'factory:' || NEW.id || ':' || NEW.status;
	INSERT INTO commitment_wake_outbox
		(id, kind, org_id, source_kind, source_id, due_at, next_send_at, change_key)
	VALUES ('gadget:' || NEW.id || ':' || NEW.completed_at || ':' || key,
		'commitment_wake', NEW.organization_id, 'gadget', NEW.id, NEW.completed_at,
		to_char((NEW.completed_at::timestamptz + interval '30 seconds') AT TIME ZONE 'UTC',
			'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), key)
	ON CONFLICT DO NOTHING;
	RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS commitment_wake_outbox_gadget ON os_gadget_executions;
--> statement-breakpoint
CREATE TRIGGER commitment_wake_outbox_gadget
AFTER INSERT OR UPDATE ON os_gadget_executions FOR EACH ROW
EXECUTE FUNCTION os_gadget_execution_commitment_wake();
--> statement-breakpoint
INSERT INTO commitment_wake_outbox
	(id, kind, org_id, source_kind, source_id, due_at, next_send_at, change_key)
SELECT 'gadget:' || id || ':' || completed_at || ':factory:' || id || ':' || status,
	'commitment_wake', organization_id, 'gadget', id, completed_at,
	to_char((completed_at::timestamptz + interval '30 seconds') AT TIME ZONE 'UTC',
		'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	'factory:' || id || ':' || status
FROM os_gadget_executions
WHERE status IN ('failed', 'completed') AND completed_at IS NOT NULL
	AND pg_input_is_valid(completed_at, 'timestamp with time zone')
ON CONFLICT DO NOTHING;
