import { describe, expect, it } from "vite-plus/test";
import { resolveConnectOrganization } from "./connect-organization";
import { enforceMcpAccess } from "./mcp-access";

const tedix = {
	organizationId: "id-tedix",
	descopeTenantId: "org_tedix",
	gatewaySlug: "tedix-unified",
};
const sample = {
	organizationId: "id-sample",
	descopeTenantId: "org_sample",
	gatewaySlug: "sample-unified",
};

describe("Connect organization targeting", () => {
	it("rejects empty, unselected, ambiguous and multi-org automatic targets", () => {
		for (const target of ["", "unselected", "auto", "tedix "]) {
			expect(() =>
				resolveConnectOrganization({ organizations: [tedix, sample] }, target),
			).toThrow();
		}
		expect(() =>
			resolveConnectOrganization({ organizations: [] }, "auto"),
		).toThrow();
		expect(() =>
			resolveConnectOrganization(
				{ organizations: [tedix, { ...sample, gatewaySlug: "tedix" }] },
				"tedix",
			),
		).toThrow();
	});
	it("only replaces active-tenant matching for the verified gateway on the Connect host", async () => {
		const resolvedApp = {
			app: {
				id: "gateway",
				name: "Tedix",
				slug: tedix.gatewaySlug,
				domain: null,
				organizationId: tedix.organizationId,
			},
			metadata: {
				mcpConfig: {
					authMode: "authenticated" as const,
					capabilities: [],
					enforcePolicies: false,
				},
			},
			tools: [],
		};
		const request = new Request("https://connect.mcp.tedix.dev/mcp", {
			headers: {
				"x-tedix-auth-type": "oauth",
				"x-tedix-auth-org-id": tedix.organizationId,
			},
		});
		const args = {
			request,
			hostname: "connect.mcp.tedix.dev",
			resolvedApp,
			env: {} as CloudflareEnv,
			oauthJwtPayload: null,
			multiOrgSelection: { organizations: [tedix] },
			isDev: false,
		};
		expect(await enforceMcpAccess(args)).toBeNull();
		for (const changed of [
			{ hostname: "tedix-unified.mcp.tedix.dev" },
			{ multiOrgSelection: { organizations: [sample] } },
			{
				resolvedApp: {
					...resolvedApp,
					app: { ...resolvedApp.app, organizationId: sample.organizationId },
				},
			},
		]) {
			expect(
				(await enforceMcpAccess({ ...args, ...changed }))?.response.status,
			).toBe(403);
		}
	});
});
