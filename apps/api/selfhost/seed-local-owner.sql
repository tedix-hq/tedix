-- Local owner for the tedix-local-demo token (Postgres form of scripts/local-demo-seed.sql).
-- Idempotent.

INSERT INTO organizations (
	id, name, slug, type, descope_tenant_id, apps_count, created_at, updated_at
) VALUES (
	'00000000-0000-4000-8000-000000000001',
	'Local Tedix',
	'local-tedix',
	'personal',
	'personal_local-demo-owner',
	0,
	'2026-08-10T00:00:00.000Z',
	'2026-08-10T00:00:00.000Z'
)
ON CONFLICT DO NOTHING;

INSERT INTO users (
	id, email, name, last_login_at, created_at, updated_at
) VALUES (
	'00000000-0000-4000-8000-000000000002',
	'owner@localhost.invalid',
	'Local Owner',
	'2026-08-10T00:00:00.000Z',
	'2026-08-10T00:00:00.000Z',
	'2026-08-10T00:00:00.000Z'
)
ON CONFLICT DO NOTHING;

INSERT INTO organization_members (
	id, organization_id, user_id, descope_user_id, email, name, role,
	status, invite_accepted_at, created_at, updated_at
) VALUES (
	'00000000-0000-4000-8000-000000000003',
	'00000000-0000-4000-8000-000000000001',
	'00000000-0000-4000-8000-000000000002',
	'local-demo-owner',
	'owner@localhost.invalid',
	'Local Owner',
	'owner',
	'active',
	'2026-08-10T00:00:00.000Z',
	'2026-08-10T00:00:00.000Z',
	'2026-08-10T00:00:00.000Z'
)
ON CONFLICT DO NOTHING;

INSERT INTO principal_identities (
	id, organization_id, principal_type, principal_id, provider, issuer,
	subject, status, metadata, last_verified_at, created_at, updated_at
) VALUES
	(
		'00000000-0000-4000-8000-000000000005',
		NULL,
		'user',
		'00000000-0000-4000-8000-000000000002',
		'descope',
		'http://localhost/tedix-local-demo',
		'local-demo-owner',
		'active',
		'{}',
		'2026-08-10T00:00:00.000Z',
		'2026-08-10T00:00:00.000Z',
		'2026-08-10T00:00:00.000Z'
	),
	(
		'00000000-0000-4000-8000-000000000006',
		'00000000-0000-4000-8000-000000000001',
		'organization',
		'00000000-0000-4000-8000-000000000001',
		'descope',
		'http://localhost/tedix-local-demo',
		'personal_local-demo-owner',
		'active',
		'{}',
		'2026-08-10T00:00:00.000Z',
		'2026-08-10T00:00:00.000Z',
		'2026-08-10T00:00:00.000Z'
	)
ON CONFLICT DO NOTHING;
