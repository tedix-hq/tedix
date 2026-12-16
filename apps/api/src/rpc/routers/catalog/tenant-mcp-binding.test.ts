import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { verifyTenantMcpBinding } from "./tenant-mcp-binding";

const mocks = vi.hoisted(() => ({
	ownsProvider: vi.fn(),
	discover: vi.fn(),
	loadProviders: vi.fn(),
}));

vi.mock("@tedix/db/queries/connection-providers", () => ({
	getConnectionProviderOwnershipForOrganization: mocks.ownsProvider,
	getConnectionProviderIssuerPin: vi.fn(async () => ({
		pinnedIssuer: "https://issuer.example",
	})),
}));
vi.mock("@tedix/auth/connection-discovery", () => ({
	discoverMcpConnectionProvider: mocks.discover,
}));
vi.mock("../../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			outboundApplication: { loadAllApplications: mocks.loadProviders },
		},
	}),
}));

it("requires a tenant-owned grant configured for the rediscovered resource and issuer", async () => {
	const context = {} as BaseContext;
	const base = {
		id: "shared-base",
		metadata: { mcpConfig: { tenantMcpEndpointRequired: true } },
	};
	const endpoint = "https://tenant-a.example/mcp";
	const providerId = "tenant-a-oauth";
	const authorizationUrl = "https://issuer.example/authorize";
	const tokenUrl = "https://issuer.example/token";
	const resourceParams = [{ key: "resource", value: endpoint }];
	const provider = {
		id: providerId,
		appType: "oauth",
		authorizationUrl,
		tokenUrl,
		authorizationUrlParams: resourceParams,
		tokenUrlParams: resourceParams,
	};
	const discovery = {
		resource: endpoint,
		protectedResourceMetadataUrl:
			"https://tenant-a.example/.well-known/oauth-protected-resource/mcp",
		authorizationServer: "https://issuer.example",
		authorizationUrl,
		tokenUrl,
	};
	mocks.ownsProvider.mockImplementation(
		async (_db, _id, org) => org === "org-a",
	);
	mocks.loadProviders.mockResolvedValue({ ok: true, data: [provider] });
	mocks.discover.mockResolvedValue({ discovery });

	await expect(
		verifyTenantMcpBinding(context, base, "org-b", endpoint, providerId),
	).rejects.toThrow("organization must own");
	expect(mocks.discover).not.toHaveBeenCalled();
	await expect(
		verifyTenantMcpBinding(
			context,
			base,
			"org-a",
			"https://other.example/mcp",
			providerId,
		),
	).rejects.toThrow("exact MCP resource");
	expect(mocks.discover).not.toHaveBeenCalled();
	mocks.loadProviders.mockResolvedValueOnce({ ok: false, data: undefined });
	await expect(
		verifyTenantMcpBinding(context, base, "org-a", endpoint, providerId),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	mocks.loadProviders.mockResolvedValueOnce({ ok: true, data: [] });
	await expect(
		verifyTenantMcpBinding(context, base, "org-a", endpoint, providerId),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(mocks.discover).not.toHaveBeenCalled();
	mocks.discover.mockResolvedValueOnce({
		discovery: {
			...discovery,
			authorizationServer: "https://other-issuer.example",
		},
	});
	await expect(
		verifyTenantMcpBinding(context, base, "org-a", endpoint, providerId),
	).rejects.toThrow("pinned OAuth issuer");
	await expect(
		verifyTenantMcpBinding(context, base, "org-a", endpoint, providerId),
	).resolves.toEqual({
		sourceAppId: base.id,
		organizationId: "org-a",
		endpoint,
		providerId,
	});
});
