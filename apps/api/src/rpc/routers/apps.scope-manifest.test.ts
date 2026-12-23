import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getAppById: vi.fn(),
	getToolsByAppId: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getAppById: mocks.getAppById };
});

vi.mock("@tedix/db/queries/tools/app-tools", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getToolsByAppId: mocks.getToolsByAppId };
});

import { appsContractRouter } from "./apps";

const ORG_ID = "org-1";
const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

type ToolOverrides = {
	toolId: string;
	config?: Record<string, unknown>;
	writeCapability?: string;
	authRequired?: boolean;
};

function stubApp(metadata: unknown, tools: ToolOverrides[]) {
	mocks.getAppById.mockResolvedValue({
		id: APP_ID,
		slug: "acme",
		organizationId: ORG_ID,
		metadata,
	});
	mocks.getToolsByAppId.mockResolvedValue(
		tools.map((tool) => ({
			toolTypeId: "rpc",
			config: { endpoint: "list/test" },
			authRequired: false,
			visibility: "public",
			...tool,
		})),
	);
}

function makeClient() {
	const context = {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/apps"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: ["apps:read"],
			roles: [],
			sub: "user-1",
		},
	} as unknown as BaseContext;

	return createRouterClient(appsContractRouter, { context });
}

describe("apps.getScopeManifest reports enforced scopes", () => {
	it("reports unmapped tools without losing the classified scope catalog", async () => {
		stubApp(null, [
			{
				toolId: "list_invoices",
				config: { endpoint: "content/listInvoices" },
				authRequired: true,
			},
			{
				toolId: "resolve_mcp_credentials",
				config: { endpoint: "mcpCredentials/resolve" },
				authRequired: true,
			},
		]);
		const manifest = await makeClient().getScopeManifest({ appId: APP_ID });
		expect(manifest.complete).toBe(false);
		expect(manifest.unclassifiedTools).toEqual(["resolve_mcp_credentials"]);
		expect(manifest.toolScopes.map((entry) => entry.toolName)).toEqual([
			"list_invoices",
		]);
	});

	it("reports the app identity and configured scope override", async () => {
		const mcpConfig = {
			descopeResourceId: "res-123",
			toolScopes: { list_invoices: ["mcp:content.write"] },
			scopeDescriptions: { "mcp:content.write": "Manage content & blog" },
		};
		stubApp({ mcpConfig }, [{ toolId: "list_invoices" }]);

		const manifest = await makeClient().getScopeManifest({ appId: APP_ID });

		expect(manifest.serverUrl).toBe("https://acme.mcp.tedix.dev");
		expect(manifest.descopeResourceId).toBe("res-123");
		expect(manifest.platformScopes.length).toBeGreaterThan(0);
		expect(manifest.toolScopes).toEqual([
			{
				scope: "mcp:content.write",
				description: "Manage content & blog",
				toolName: "list_invoices",
				requiresConsent: true,
			},
		]);
	});

	it("keeps the per-tool policy scope for an enforcePolicies app", async () => {
		stubApp({ mcpConfig: { enforcePolicies: true } }, [
			{ toolId: "list_invoices" },
		]);

		const manifest = await makeClient().getScopeManifest({ appId: APP_ID });

		expect(manifest.toolScopes.map((entry) => entry.scope)).toEqual([
			"mcp:list.invoices",
		]);
	});

	it("uses the domain admin scope for a declared-destructive tool", async () => {
		stubApp(null, [
			{
				toolId: "sync_ledger",
				config: { endpoint: "sync/test" },
				writeCapability: "destructive",
			},
		]);

		const manifest = await makeClient().getScopeManifest({ appId: APP_ID });

		expect(manifest.toolScopes.map((entry) => entry.scope)).toEqual([
			"mcp:content.admin",
		]);
	});
});
