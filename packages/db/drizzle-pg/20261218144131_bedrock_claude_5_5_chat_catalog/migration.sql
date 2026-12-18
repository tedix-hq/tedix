-- Publish the Bedrock US inference profiles in the Postgres chat catalog.
-- Keep the previous revision and any entries that were already published.
WITH head AS (
	SELECT *
	FROM policy_packs
	WHERE scope = 'system' AND slug = 'model-catalog' AND organization_id IS NULL
	ORDER BY version DESC
	LIMIT 1
), bedrock_profiles(position, entry) AS (
	VALUES
		(1, '{"ref":"aws-bedrock/us.anthropic.claude-opus-5-5","provider":"aws-bedrock","modelId":"us.anthropic.claude-opus-5-5","label":"Claude Opus 5.5 (Bedrock)","reasoning":false,"tier":"frontier","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}'::jsonb),
		(2, '{"ref":"aws-bedrock/us.anthropic.claude-sonnet-5-5","provider":"aws-bedrock","modelId":"us.anthropic.claude-sonnet-5-5","label":"Claude Sonnet 5.5 (Bedrock)","reasoning":false,"tier":"balanced","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}'::jsonb)
)
INSERT INTO policy_packs (
	name, slug, description, scope, target, status, version,
	supersedes_revision_id, change_summary, published_at, published_by, definition
)
SELECT
	head.name, head.slug, head.description, head.scope, head.target, head.status,
	head.version + 1, head.id, 'Add Claude Opus 5.5 and Sonnet 5.5 on Amazon Bedrock',
	to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	'platform',
	jsonb_set(head.definition, '{modelCatalog,entries}', catalog.entries || missing.entries)
FROM head
CROSS JOIN LATERAL (SELECT head.definition #> '{modelCatalog,entries}' AS entries) AS catalog
CROSS JOIN LATERAL (
	SELECT jsonb_agg(profile.entry ORDER BY profile.position) AS entries
	FROM bedrock_profiles AS profile
	WHERE NOT EXISTS (
		SELECT 1
		FROM jsonb_array_elements(
			CASE WHEN jsonb_typeof(catalog.entries) = 'array' THEN catalog.entries ELSE '[]'::jsonb END
		) AS existing(entry)
		WHERE existing.entry ->> 'ref' = profile.entry ->> 'ref'
	)
) AS missing
WHERE head.target = 'shared'
	AND head.status = 'active'
	AND pg_input_is_valid(head.published_at, 'timestamp with time zone')
	AND btrim(head.published_by) <> ''
	AND jsonb_typeof(catalog.entries) = 'array'
	AND missing.entries IS NOT NULL;
