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

import { jwtTenantMatchesApp } from "./tenant-match";

describe("tenant-match", () => {
	it("rejects a token without tenant context", async () => {
		await expect(
			jwtTenantMatchesApp({}, "org_no_context", env),
		).resolves.toEqual({ ok: false, reason: "no_tenant_context" });
	});

	it("rejects when the tenant lookup fails", async () => {
		failingOrgs.add("org_unavailable");
		await expect(
			jwtTenantMatchesApp({ dct: "tenant_caller" }, "org_unavailable", env),
		).resolves.toEqual({ ok: false, reason: "tenant_lookup_failed" });
	});

	it("rejects when the app organization has no tenant", async () => {
		await expect(
			jwtTenantMatchesApp({ dct: "tenant_caller" }, "org_without_tenant", env),
		).resolves.toEqual({ ok: false, reason: "org_has_no_tenant" });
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
			reason: "not_member",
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
			reason: "tenant_mismatch",
		});
	});

	it("rejects mismatched tenants", async () => {
		orgTenants.set("org_acme_mismatch", "tenant_acme");

		await expect(
			jwtTenantMatchesApp({ dct: "tenant_tedix" }, "org_acme_mismatch", env),
		).resolves.toEqual({
			ok: false,
			reason: "tenant_mismatch",
		});
	});
});
