-- Open review steps of Work with no project were skipped by every runner. Move
-- them to their organization's Inbox area, as new ones are.
INSERT INTO projects (id, org_id, key, name, created_at)
SELECT gen_random_uuid()::text, waiting.org_id, 'INBOX', 'Inbox',
	to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM (
	SELECT DISTINCT org_id FROM work_items
	WHERE project_id IS NULL AND review_of_work_item_id IS NOT NULL
		AND disposition = 'accepted'
) waiting
ON CONFLICT (org_id, key) DO NOTHING;
--> statement-breakpoint
UPDATE work_items AS step
SET project_id = inbox.id,
	admission_spec_revision = gen_random_uuid()::text,
	version = step.version + 1,
	updated_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM projects AS inbox
WHERE inbox.org_id = step.org_id AND inbox.key = 'INBOX'
	AND step.project_id IS NULL AND step.review_of_work_item_id IS NOT NULL
	AND step.disposition = 'accepted';
