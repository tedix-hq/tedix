-- Model names say what the model is, not where it runs; its reference still does.
-- The newer, cheaper Astra comes before the older one. Nothing else changes.
WITH head AS (
	SELECT *
	FROM policy_packs
	WHERE scope = 'system' AND slug = 'model-catalog' AND organization_id IS NULL
	ORDER BY version DESC
	LIMIT 1
), listed AS (
	SELECT item.entry, item.position
	FROM head
	CROSS JOIN LATERAL jsonb_array_elements(
		CASE WHEN jsonb_typeof(head.definition #> '{modelCatalog,entries}') = 'array'
			THEN head.definition #> '{modelCatalog,entries}' ELSE '[]'::jsonb END
	) WITH ORDINALITY AS item(entry, position)
), renamed AS (
	SELECT jsonb_agg(
		CASE WHEN listed.entry ->> 'label' LIKE '% (Bedrock)'
			THEN jsonb_set(listed.entry, '{label}', to_jsonb(regexp_replace(listed.entry ->> 'label', ' \(Bedrock\)$', '')))
			ELSE listed.entry END
		ORDER BY CASE WHEN listed.entry ->> 'ref' = 'azure-openai/gpt-6-astra'
			THEN greatest(listed.position, (SELECT newer.position + 0.5 FROM listed AS newer WHERE newer.entry ->> 'ref' = 'azure-openai/gpt-6.3-astra'))
			ELSE listed.position END
	) AS entries
	FROM listed
)
INSERT INTO policy_packs (
	name, slug, description, scope, target, status, version,
	supersedes_revision_id, change_summary, published_at, published_by, definition
)
SELECT
	head.name, head.slug, head.description, head.scope, head.target, head.status,
	head.version + 1, head.id, 'Leave the host out of model names and list GPT-6.3 Astra before GPT-6 Astra',
	to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	'platform',
	jsonb_set(head.definition, '{modelCatalog,entries}', renamed.entries)
FROM head
CROSS JOIN renamed
WHERE head.target = 'shared'
	AND head.status = 'active'
	AND renamed.entries IS NOT NULL
	AND renamed.entries <> head.definition #> '{modelCatalog,entries}';
