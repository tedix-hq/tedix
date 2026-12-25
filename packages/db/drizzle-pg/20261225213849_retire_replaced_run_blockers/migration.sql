-- Once for run-blocker cards already open beside a newer one on the same Work.
-- New cards retire older ones in the write that raises them
-- (retireReplacedRunBlocks). Capability questions are shared and stay. A card's
-- metadata is immutable, so the replacing card is named in the audit record.
WITH newest AS (
	SELECT DISTINCT ON (org_id, work_item_id) org_id, work_item_id, id, created_at
	FROM work_interactions
	WHERE source = 'work-run-block' AND creator_type = 'system'
		AND work_item_id IS NOT NULL AND metadata->>'capability' IS NULL
	ORDER BY org_id, work_item_id, created_at DESC, id DESC
), retired AS (
	UPDATE work_interactions AS older
	SET status = 'cancelled',
		cancelled_at = to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
		resolution_fence = gen_random_uuid()::text,
		version = older.version + 1
	FROM newest
	WHERE older.org_id = newest.org_id AND older.work_item_id = newest.work_item_id
		AND older.id <> newest.id AND older.created_at < newest.created_at
		AND older.status = 'open' AND older.source = 'work-run-block'
		AND older.creator_type = 'system' AND older.metadata->>'capability' IS NULL
	RETURNING older.org_id, older.id, older.resolution_fence, newest.id AS replaced_by
)
INSERT INTO audit_delivery_outbox (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, metadata, "timestamp")
SELECT resolution_fence || ':' || id, org_id, 'tedix', 'service', 'decision.superseded', 'work_interaction', id,
	jsonb_build_object('reason', 'newer_run_blocker', 'replacedById', replaced_by), now()
FROM retired;
