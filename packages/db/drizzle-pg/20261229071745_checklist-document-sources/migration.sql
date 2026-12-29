-- Recover the generated Details link on existing checklist tasks. Keep only
-- the reference; the document route still checks access and supplies the title.
WITH checklist_tasks AS (
	SELECT id, org_id, created_at, lower(substring(
		split_part(description, E'\n', 1) FROM
		'^Source: \[Open the document\]\(/outputs/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})\)\r?$'
	)) AS output_id
	FROM work_items
	WHERE description LIKE 'Source: [Open the document](/outputs/%'
)
INSERT INTO work_item_sources
	(id, org_id, work_item_id, provider, external_id, kind, external_url, created_at)
SELECT gen_random_uuid()::text, org_id, id, 'tedix-output', output_id, 'document',
	'/outputs/' || output_id, created_at
FROM checklist_tasks
WHERE output_id IS NOT NULL
ON CONFLICT DO NOTHING;
