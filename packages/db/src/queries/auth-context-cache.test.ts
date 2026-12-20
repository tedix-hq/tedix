import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	invalidateAuthContextCache,
	readAuthContextCacheVersion,
} from "./auth-context-cache";

async function fixture() {
	const result = await createMigratedPostgres();
	onTestFinished(result.close);
	return result;
}

describe("authorization cache version fence", () => {
	it("advances atomically for raw SQL role, permission, membership and identity changes", async () => {
		const { engine, db } = await fixture();
		await engine.exec(
			"INSERT INTO users (id, email) VALUES ('user-one', 'one@example.test')",
		);
		let version = await readAuthContextCacheVersion(db);
		for (const statement of [
			"INSERT INTO organizations (id, name, slug) VALUES ('org-one', 'One', 'one')",
			"INSERT INTO organization_members (id, organization_id, descope_user_id, email, role) VALUES ('member-one', 'org-one', 'subject-one', 'one@example.test', 'owner')",
			"UPDATE organization_members SET role = 'viewer' WHERE id = 'member-one'",
			"UPDATE organization_members SET custom_permissions = '[]' WHERE id = 'member-one'",
			"UPDATE organization_members SET status = 'deactivated' WHERE id = 'member-one'",
			"DELETE FROM organization_members WHERE id = 'member-one'",
			"UPDATE organizations SET descope_tenant_id = 'tenant-one' WHERE id = 'org-one'",
			"UPDATE organizations SET metadata = jsonb_set(coalesce(metadata, '{}'), '{identityProvider}', jsonb_build_object('issuer', 'https://issuer.example.test', 'clientId', 'old-client')) WHERE id = 'org-one'",
			"UPDATE organizations SET metadata = jsonb_set(metadata, '{identityProvider,clientId}', to_jsonb('new-client'::text)) WHERE id = 'org-one'",
			"UPDATE organizations SET metadata = metadata - 'identityProvider' WHERE id = 'org-one'",
			"UPDATE organizations SET metadata = jsonb_set(coalesce(metadata, '{}'), '{retiredAt}', to_jsonb('2026-01-01T00:00:00Z'::text)) WHERE id = 'org-one'",
			"INSERT INTO principal_identities (id, provider, issuer, subject, principal_type, principal_id, created_at, updated_at) VALUES ('identity-one', 'descope', 'issuer', 'subject-one', 'user', 'user-one', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
			"UPDATE principal_identities SET status = 'revoked' WHERE id = 'identity-one'",
		]) {
			await engine.exec(statement);
			const next = await readAuthContextCacheVersion(db);
			expect(next, statement).not.toBe(version);
			version = next;
		}
		expect(
			(
				await engine.query(
					"SELECT metadata, jsonb_typeof(metadata) AS kind FROM organizations WHERE id = 'org-one'",
				)
			).rows,
		).toEqual([
			{ metadata: { retiredAt: "2026-01-01T00:00:00Z" }, kind: "object" },
		]);
	});

	it("invalidates on broker logout and OIDC session deletion", async () => {
		const { engine, db } = await fixture();
		const before = await readAuthContextCacheVersion(db);
		await invalidateAuthContextCache(db);
		expect(await readAuthContextCacheVersion(db)).not.toBe(before);
		await engine.exec(
			"INSERT INTO organizations (id, name, slug) VALUES ('org-one', 'One', 'one')",
		);
		await engine.exec(
			"INSERT INTO oidc_sessions (id, organization_id, kind, config_digest, expires_at) VALUES ('session-one', 'org-one', 'session', 'digest', 9999999999)",
		);
		const version = await readAuthContextCacheVersion(db);
		await engine.exec("DELETE FROM oidc_sessions WHERE id = 'session-one'");
		expect(await readAuthContextCacheVersion(db)).not.toBe(version);
	});
});
