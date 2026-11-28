-- Synchronize Postgres tedi_approval_requests derived payload columns and backfill existing rows.
DO $install$
BEGIN
	LOCK TABLE tedi_approval_requests IN SHARE ROW EXCLUSIVE MODE;

	UPDATE tedi_approval_requests
	SET
		work_item_id = CASE WHEN jsonb_typeof(payload -> 'workItemId') = 'string' THEN payload ->> 'workItemId' END,
		execution_status = payload #>> '{execution,status}',
		execution_dismissed_at = payload #>> '{execution,dismissedAt}',
		consumed_at = payload ->> 'consumedAt',
		delegated_owner_id = payload #>> '{delegatedApproval,ownerId}'
	WHERE
		work_item_id IS DISTINCT FROM (CASE WHEN jsonb_typeof(payload -> 'workItemId') = 'string' THEN payload ->> 'workItemId' END)
		OR execution_status IS DISTINCT FROM (payload #>> '{execution,status}')
		OR execution_dismissed_at IS DISTINCT FROM (payload #>> '{execution,dismissedAt}')
		OR consumed_at IS DISTINCT FROM (payload ->> 'consumedAt')
		OR delegated_owner_id IS DISTINCT FROM (payload #>> '{delegatedApproval,ownerId}');

	EXECUTE $definition$
	CREATE FUNCTION tedi_approval_requests_sync_payload_fields_fn() RETURNS trigger LANGUAGE plpgsql AS $body$
	BEGIN
		NEW.work_item_id := CASE WHEN jsonb_typeof(NEW.payload -> 'workItemId') = 'string' THEN NEW.payload ->> 'workItemId' END;
		NEW.execution_status := NEW.payload #>> '{execution,status}';
		NEW.execution_dismissed_at := NEW.payload #>> '{execution,dismissedAt}';
		NEW.consumed_at := NEW.payload ->> 'consumedAt';
		NEW.delegated_owner_id := NEW.payload #>> '{delegatedApproval,ownerId}';
		RETURN NEW;
	END;
	$body$;
	CREATE TRIGGER tedi_approval_requests_00_sync_payload_fields
	BEFORE INSERT OR UPDATE ON tedi_approval_requests
	FOR EACH ROW EXECUTE FUNCTION tedi_approval_requests_sync_payload_fields_fn();
	$definition$;
END
$install$;
--> statement-breakpoint
CREATE INDEX "idx_approval_requests_delegated_owner" ON "tedi_approval_requests" ("org_id","delegated_owner_id","resolved_at") WHERE "delegated_owner_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_approval_requests_pending_expiry" ON "tedi_approval_requests" ("expires_at") WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_approval_requests_open_execution" ON "tedi_approval_requests" ("execution_status","expires_at") WHERE "status" = 'approved' AND "action_type" = 'mcp.tool_call' AND "execution_status" IN ('queued', 'running', 'failed') AND "execution_dismissed_at" IS NULL;
