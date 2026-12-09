-- Add chat catalog entries for Anthropic and OpenAI models. Tedix holds no
-- account with either vendor: these models run only on an organization's own
-- key (Settings > Providers), and the per-organization catalog shows them only
-- to an organization whose enabled key serves that vendor. Publish a new
-- model-catalog revision at version+1 that appends the four entries to the
-- active shared system head; a head that already lists any of them is left
-- unchanged. The superseded head stays untouched.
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
	'Add Anthropic and OpenAI chat models that run on an organization''s own key',
	'2026-12-09T22:00:00.000Z',
	'platform',
	json_insert(
		json_insert(
		json_insert(
		json_insert(
		definition,
		'$.modelCatalog.entries[#]',
		json('{"ref":"anthropic/claude-sonnet-4-6","provider":"anthropic","modelId":"claude-sonnet-4-6","label":"Claude Sonnet 4.6","reasoning":false,"tier":"balanced","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}')
	),
		'$.modelCatalog.entries[#]',
		json('{"ref":"anthropic/claude-haiku-4-5","provider":"anthropic","modelId":"claude-haiku-4-5","label":"Claude Haiku 4.5","reasoning":false,"tier":"economy","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}')
	),
		'$.modelCatalog.entries[#]',
		json('{"ref":"openai/gpt-6.1-terra","provider":"openai","modelId":"gpt-6.1-terra","label":"GPT-6.1 Terra","reasoning":false,"tier":"balanced","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}')
	),
		'$.modelCatalog.entries[#]',
		json('{"ref":"openai/gpt-6-luna","provider":"openai","modelId":"gpt-6-luna","label":"GPT-6 Luna","reasoning":false,"tier":"economy","imageInput":"supported","governance":{"weightAccess":"closed-weights","residencyControl":"customer-provider","routingMode":"fixed"},"lifecycle":"active"}')
	),
	'2026-12-09T22:00:00.000Z',
	'2026-12-09T22:00:00.000Z'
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
		WHERE json_extract(value, '$.ref') IN ('anthropic/claude-sonnet-4-6', 'anthropic/claude-haiku-4-5', 'openai/gpt-6.1-terra', 'openai/gpt-6-luna')
	);
