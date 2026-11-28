import { describe, expect, it, vi } from "vite-plus/test";

const orgTenants = new Map<string, string | null>();
const failingOrgs = new Set<string>();
const env = { API_SERVICE: { fetch: vi.fn() } as unknown as Fetcher };

vi.mock("./api-client", () => ({
	getApiClient: () => ({
		organizations: {
			get: async ({ organizationId }: { organizationId: string }) => {
				if (failingOrgs.has(organizationId)) {
					throw new Error("service binding unavailable");
				}
				return {
					descopeTenantId: orgTenants.get(organizationId) ?? null,
				};
			},
		},
	}),
}));

import { extractJwtTenantId, jwtTenantMatchesApp } from "./tenant-match";

function createD1Mock(row: Record<string, unknown> | null) {
	return {
		prepare: () => ({
			bind() {
				return this;
			},
			first: async <T = unknown>() => row as T | null,
			raw: async () => (row ? [Object.keys(row).map((key) => row[key])] : []),
		}),
	};
}

describe("tenant-match", () => {
	it("extracts the tenant from dct", () => {
		expect(extractJwtTenantId({ dct: "tenant_current" })).toBe(
			"tenant_current",
		);
	});

	it("returns null when dct is absent", () => {
		expect(extractJwtTenantId({})).toBeNull();
		expect(extractJwtTenantId(null)).toBeNull();
	});

	it("rejects OAuth payloads without tenant context", async () => {
		await expect(
			jwtTenantMatchesApp({}, "org_no_tenant", env),
		).resolves.toEqual({
			ok: false,
			reason: "JWT has no tenant context",
		});
	});

	it("accepts a resource-bound AIH user access token through signed tenant membership", async () => {
		orgTenants.set("org_aih_member", "tenant_aih");
		await expect(
			jwtTenantMatchesApp(
				{
					azp: "https://client.example/.well-known/oauth-client.json",
					tenants: { tenant_aih: { roles: ["member"] } },
					token_type: "access_token",
				},
				"org_aih_member",
				env,
			),
		).resolves.toEqual({ ok: true });
	});

	it("rejects an AIH access token that is not a member of the app tenant", async () => {
		orgTenants.set("org_aih_other", "tenant_expected");
		await expect(
			jwtTenantMatchesApp(
				{
					azp: "https://client.example/.well-known/oauth-client.json",
					tenants: { tenant_other: {} },
					token_type: "access_token",
				},
				"org_aih_other",
				env,
			),
		).resolves.toEqual({
			ok: false,
			reason:
				'JWT has no active tenant and is not a member of app tenant "tenant_expected"',
		});
	});

	it("never lets membership override a mismatched active tenant", async () => {
		orgTenants.set("org_aih_mismatch", "tenant_expected_active");
		await expect(
			jwtTenantMatchesApp(
				{
					azp: "client",
					dct: "tenant_wrong_active",
					tenants: { tenant_expected_active: {} },
					token_type: "access_token",
				},
				"org_aih_mismatch",
				env,
			),
		).resolves.toEqual({
			ok: false,
			reason:
				'JWT tenant "tenant_wrong_active" does not match app\'s tenant "tenant_expected_active"',
		});
	});

	it("rejects when the app organization has no Descope tenant id", async () => {
		orgTenants.set("org_missing", null);

		await expect(
			jwtTenantMatchesApp({ dct: "tenant_acme" }, "org_missing", env),
		).resolves.toEqual({
			ok: false,
			reason: 'App organization "org_missing" has no Descope tenant id',
		});
	});

	it("rejects mismatched tenants", async () => {
		orgTenants.set("org_acme_mismatch", "tenant_acme");

		await expect(
			jwtTenantMatchesApp({ dct: "tenant_tedix" }, "org_acme_mismatch", env),
		).resolves.toEqual({
			ok: false,
			reason:
				'JWT tenant "tenant_tedix" does not match app\'s tenant "tenant_acme"',
		});
	});

	it("accepts matching tenants", async () => {
		orgTenants.set("org_acme_match", "tenant_acme");

		await expect(
			jwtTenantMatchesApp({ dct: "tenant_acme" }, "org_acme_match", env),
		).resolves.toEqual({ ok: true });
	});

	it("rejects a failed lookup with a transient reason, then recovers without waiting out the cache TTL", async () => {
		failingOrgs.add("org_flaky");
		orgTenants.set("org_flaky", "tenant_flaky");

		await expect(
			jwtTenantMatchesApp({ dct: "tenant_flaky" }, "org_flaky", env),
		).resolves.toEqual({
			ok: false,
			reason:
				'Tenant lookup for app organization "org_flaky" failed; retry shortly',
		});

		// Lookup succeeds again → the earlier failure must not have been cached.
		failingOrgs.delete("org_flaky");
		await expect(
			jwtTenantMatchesApp({ dct: "tenant_flaky" }, "org_flaky", env),
		).resolves.toEqual({
			ok: true,
		});
	});

	it("uses the direct D1 organization tenant mapping before API fallback", async () => {
		orgTenants.set("org_tedix_d1", null);

		await expect(
			jwtTenantMatchesApp({ dct: "org_tedix" }, "org_tedix_d1", {
				...env,
				DB: createD1Mock({
					descopeTenantId: "org_tedix",
				}) as unknown as D1Database,
			}),
		).resolves.toEqual({ ok: true });
	});

	it("reads D1 tenant lookups from a replica session first and falls back to primary on miss", async () => {
		const replicaSession = createD1Mock({ descopeTenantId: "org_replica_hit" });
		const primaryPrepare = vi.fn(() => {
			throw new Error("primary should not be queried when replica hits");
		});
		const withSession = vi.fn(() => replicaSession);

		await expect(
			jwtTenantMatchesApp({ dct: "org_replica_hit" }, "org_d1_replica_hit", {
				...env,
				DB: {
					withSession,
					prepare: primaryPrepare,
				} as unknown as D1Database,
			}),
		).resolves.toEqual({ ok: true });
		expect(withSession).toHaveBeenCalledExactlyOnceWith("first-unconstrained");
		expect(primaryPrepare).not.toHaveBeenCalled();

		// Empty replica answer re-reads on primary before caching.
		const emptyReplica = createD1Mock(null);
		const primaryHit = createD1Mock({
			descopeTenantId: "org_primary_fallback",
		});
		const withSessionMiss = vi.fn(() => emptyReplica);

		await expect(
			jwtTenantMatchesApp(
				{ dct: "org_primary_fallback" },
				"org_d1_replica_miss",
				{
					...env,
					DB: {
						withSession: withSessionMiss,
						prepare: primaryHit.prepare,
					} as unknown as D1Database,
				},
			),
		).resolves.toEqual({ ok: true });
		expect(withSessionMiss).toHaveBeenCalledExactlyOnceWith(
			"first-unconstrained",
		);
	});
});
