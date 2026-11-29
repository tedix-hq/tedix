-- Publish a non-empty model fallback for cloudflare/auto. Since the Auto pool
-- was narrowed to @cf/qwen/qwen3.8-27b (ops 5388652, 20 Nov 2026), ~80k-char
-- Auto requests stream nothing and die as incomplete streams; the published
-- and organization fallback lists are empty, so there is no model to move to.
-- Publish a new model-catalog revision whose fallback moves cloudflare/auto to
-- azure-openai/gpt-6.1-terra, the platform default already proven on the same
-- large judge prompts via the production pin. Only the active shared
-- system head whose fallback ladder is empty — and whose catalog actively
-- offers both refs — is republished; installations with their own ladder or
-- without those models keep their policy unchanged. A publish mints a new
-- revision row at version+1; the superseded head stays untouched.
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
	'Fallback cloudflare/auto to azure-openai/gpt-6.1-terra; the single-model Auto pool stalls on large prompts',
	'2026-11-29T11:45:00.000Z',
	'platform',
	json_set(
		definition,
		'$.modelCatalog.fallback',
		json('{"version":1,"maxTransitions":1,"ladder":{"cloudflare/auto":["azure-openai/gpt-6.1-terra"]}}')
	),
	'2026-11-29T11:45:00.000Z',
	'2026-11-29T11:45:00.000Z'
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
	AND coalesce(json_extract(definition, '$.modelCatalog.fallback.ladder'), '{}') = '{}'
	AND EXISTS (
		SELECT 1
		FROM json_each(json_extract(definition, '$.modelCatalog.entries'))
		WHERE json_extract(value, '$.ref') = 'cloudflare/auto'
			AND json_extract(value, '$.lifecycle') = 'active'
	)
	AND EXISTS (
		SELECT 1
		FROM json_each(json_extract(definition, '$.modelCatalog.entries'))
		WHERE json_extract(value, '$.ref') = 'azure-openai/gpt-6.1-terra'
			AND json_extract(value, '$.lifecycle') = 'active'
	);
