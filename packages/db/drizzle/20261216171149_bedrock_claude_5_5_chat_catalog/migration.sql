-- Offer Claude Opus 5.5 and Sonnet 5.5 on Amazon Bedrock to tedis. Both run
-- through the US cross-region inference profile (us.anthropic.*), the same ids
-- the runner fleet already uses, and Bedrock bills them against AWS Activate
-- credits. Publish a new model-catalog revision at version+1 that appends the
-- two entries to the active shared system head; a head that already lists
-- either of them is left unchanged. The superseded head stays untouched.
INSERT INTO policy_packs (
	id,
	organization_id,
	name,
	slug,
	description,
	scope,
	target,
	status,
	version,
	supersedes_revision_id,
	change_summary,
	published_at,
	published_by,
	definition,
	created_at,
	updated_at
)
SELECT
	lower(
		hex(randomblob(4)) || '-' ||
		hex(randomblob(2)) || '-' ||
		'4' || substr(hex(randomblob(2)), 2) || '-' ||
		substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
		hex(randomblob(6))
	),
	NULL,
	name,
	slug,
	description,
	scope,
	target,
	'active',
	version + 1,
	id,
	'Add Claude Opus 5.5 and Sonnet 5.5 on Amazon Bedrock',
	'2026-12-16T17:15:00.000Z',
	'platform',
	json_insert(
		json_insert(
		definition,
		'$.modelCatalog.entries[#]',
		json('{"ref":"aws-bedrock/us.anthropic.claude-opus-5-5","provider":"aws-bedrock","modelId":"us.anthropic.claude-opus-5-5","label":"Claude Opus 5.5 (Bedrock)","reasoning":false,"tier":"frontier","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}')
	),
		'$.modelCatalog.entries[#]',
		json('{"ref":"aws-bedrock/us.anthropic.claude-sonnet-5-5","provider":"aws-bedrock","modelId":"us.anthropic.claude-sonnet-5-5","label":"Claude Sonnet 5.5 (Bedrock)","reasoning":false,"tier":"balanced","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}')
	),
	'2026-12-16T17:15:00.000Z',
	'2026-12-16T17:15:00.000Z'
FROM policy_packs
WHERE scope = 'system'
	AND slug = 'model-catalog'
	AND organization_id IS NULL
	AND target = 'shared'
	AND status = 'active'
	AND published_at IS NOT NULL
	AND published_by IS NOT NULL
	AND version = (
		SELECT max(version)
		FROM policy_packs
		WHERE scope = 'system'
			AND slug = 'model-catalog'
			AND organization_id IS NULL
	)
	AND json_type(definition, '$.modelCatalog.entries') = 'array'
	AND NOT EXISTS (
		SELECT 1
		FROM json_each(json_extract(definition, '$.modelCatalog.entries'))
		WHERE json_extract(value, '$.ref') IN ('aws-bedrock/us.anthropic.claude-opus-5-5', 'aws-bedrock/us.anthropic.claude-sonnet-5-5')
	);
