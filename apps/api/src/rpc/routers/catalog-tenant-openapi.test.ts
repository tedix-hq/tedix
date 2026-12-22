import { UninstallTenantMcpAppInputSchema } from "@tedix/api-contract/schemas/catalog-install";
import { CreateTenantOpenApiMcpAppInputSchema } from "@tedix/api-contract/schemas/catalog-openapi";
import { describe, expect, it } from "vite-plus/test";
import { catalogRouterTestInternals } from "./catalog";

const baseInput = {
	appSlug: "acme-api",
	name: "acme API",
	targetAggregatorSlug: "acme-unified",
	baseUrl: "https://api.acme.example",
	specText: `
openapi: 3.0.0
info:
  title: acme API
  version: "7"
paths:
  /units:
    get:
      operationId: listUnits
      responses:
        "200":
          description: OK
`,
};

describe("tenant OpenAPI MCP app schema", () => {
	it("accepts inline YAML specs and applies tenant-safe defaults", () => {
		const parsed = CreateTenantOpenApiMcpAppInputSchema.parse(baseInput);

		expect(parsed.visibility).toBe("private");
		expect(parsed.toolScopes).toEqual(["mcp:content.write"]);
		expect(parsed.catalogDiscoverable).toBe(false);
		expect(parsed.dryRun).toBe(true);
	});

	it("does not allow provider provisioning and provider reuse together", () => {
		const result = CreateTenantOpenApiMcpAppInputSchema.safeParse({
			...baseInput,
			connectionProviderId: "acme-api-key",
			connectionProvider: { type: "api_key" },
		});
		expect(result.error?.issues).toMatchObject([
			{ path: ["connectionProvider"] },
		]);
	});

	it("requires a spec source", () => {
		const result = CreateTenantOpenApiMcpAppInputSchema.safeParse({
			...baseInput,
			specText: undefined,
		});
		expect(result.error?.issues).toMatchObject([{ path: ["specUrl"] }]);
	});
});

describe("tenant MCP app uninstall schema", () => {
	it("defaults to previewing the detach and removal of tool scopes", () => {
		const parsed = UninstallTenantMcpAppInputSchema.parse({
			targetAggregatorSlug: "acme-unified",
			slug: "acme-api-acme",
		});

		expect(parsed).toMatchObject({
			removeToolScopes: true,
			dryRun: true,
		});
	});

	it("rejects empty detach selectors", () => {
		const result = UninstallTenantMcpAppInputSchema.safeParse({
			targetAggregatorSlug: "acme-unified",
		});
		expect(result.error?.issues).toMatchObject([{ path: ["slug"] }]);
	});
});

describe("tenant OpenAPI MCP app import helpers", () => {
	it("parses YAML specText before queueing the OpenAPI workflow", () => {
		const input = CreateTenantOpenApiMcpAppInputSchema.parse({
			...baseInput,
			prefix: "acme_api",
		});

		const importInput = catalogRouterTestInternals.tenantOpenApiImportInput(
			input,
			"9c787c38-7605-46a6-9f89-091238ec444d",
			"fallback_namespace",
		);

		expect(importInput.namespace).toBe("acme_api");
		expect(importInput.connectionScope).toBe("tenant");
		expect(importInput.spec).toMatchObject({
			paths: { "/units": { get: { operationId: "listUnits" } } },
		});
	});

	it("stores durable OpenAPI sync config without legacy connection labels", () => {
		const credentialProfile = {
			inputFields: [
				{
					name: "apiKey",
					label: "acme API key",
					type: "password" as const,
					required: true,
				},
			],
			tokenTemplate: "{apiKey}",
			authHeader: "Authorization",
			authTemplate: "Token {token}",
		};
		const metadata = catalogRouterTestInternals.openApiSyncMetadataFromInput(
			{
				appId: "9c787c38-7605-46a6-9f89-091238ec444d",
				specUrl: "https://example.com/acme-api.yaml",
				baseUrl: "https://api.acme.example",
				namespace: "acme_api",
				connectionProviderId: "acme-api-key",
				authHeader: "X-API-Key",
				authTemplate: "{token}",
			},
			{ mcpConfig: { connectionLabel: "legacy", authMode: "authenticated" } },
			credentialProfile,
		);

		expect(metadata).toMatchObject({
			mcpConfig: {
				authMode: "authenticated",
				credentialProfile,
				openApiSync: {
					enabled: true,
					specUrl: "https://example.com/acme-api.yaml",
					baseUrl: "https://api.acme.example",
					namespace: "acme_api",
					connectionProviderId: "acme-api-key",
					connectionScope: "tenant",
					authHeader: "X-API-Key",
					authTemplate: "{token}",
					credentialProfile,
				},
			},
		});
		expect(metadata.mcpConfig).not.toHaveProperty("connectionLabel");
	});

	it("refuses to plan a dynamically registered OAuth provider", () => {
		const input = CreateTenantOpenApiMcpAppInputSchema.parse({
			...baseInput,
			connectionProvider: {
				type: "oauth",
				name: "Acme OAuth",
				useDcr: true,
				dcrUrl: "https://auth.acme.example/register",
			},
		});
		expect(() =>
			catalogRouterTestInternals.tenantOpenApiConnectionProviderPlan(
				input,
				"acme-api",
				"acme",
			),
		).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
	});

	it("plans a tenant-scoped Descope provider for authenticated imports", () => {
		const input = CreateTenantOpenApiMcpAppInputSchema.parse({
			...baseInput,
			authHeader: "Authorization",
			authTemplate: "Token {token}",
			connectionProvider: {
				name: "Acme API Key",
			},
		});

		const plan = catalogRouterTestInternals.tenantOpenApiConnectionProviderPlan(
			input,
			"acme-api",
			"acme",
		);

		expect(plan).toMatchObject({
			id: "acme-api-key",
			type: "api_key",
			config: {
				type: "api_key",
				credentialProfile: {
					inputFields: [
						{
							name: "apiKey",
							type: "password",
							required: true,
						},
					],
					tokenTemplate: "{apiKey}",
					authHeader: "Authorization",
					authTemplate: "Token {token}",
				},
			},
		});
	});

	it("keeps generated provider ids inside Descope outbound app limits", () => {
		const input = CreateTenantOpenApiMcpAppInputSchema.parse({
			...baseInput,
			appSlug: "obsidian-local-rest-api",
			name: "Obsidian Local REST API",
			connectionProvider: {
				name: "Obsidian Local REST API",
			},
		});

		const plan = catalogRouterTestInternals.tenantOpenApiConnectionProviderPlan(
			input,
			"obsidian-local-rest-api",
			"acme",
		);

		expect(plan?.id).toBe("obsidian-local-rest-api-key");
	});

	it("imports with the existing provider even when auth settings would trigger provisioning", () => {
		const input = CreateTenantOpenApiMcpAppInputSchema.parse({
			...baseInput,
			connectionProviderId: "acme-api-key",
			authHeader: "Authorization",
			authTemplate: "Token {token}",
		});

		const plan = catalogRouterTestInternals.tenantOpenApiConnectionProviderPlan(
			input,
			"acme-api",
			"acme",
		);

		expect(plan).toBeNull();

		const importInput = catalogRouterTestInternals.tenantOpenApiImportInput(
			input,
			"9c787c38-7605-46a6-9f89-091238ec444d",
			"fallback_namespace",
		);

		expect(importInput).toMatchObject({
			connectionProviderId: "acme-api-key",
			authHeader: "Authorization",
			authTemplate: "Token {token}",
		});
	});
});
