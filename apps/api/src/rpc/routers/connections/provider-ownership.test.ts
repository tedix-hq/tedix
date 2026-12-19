import { createRouterClient } from "@orpc/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as providers from "@tedix/db/queries/connection-providers";
import * as audit from "@tedix/db/queries/audit";
import * as auth from "@tedix/auth/connection-providers";
import * as tediReads from "@tedix/db/queries/tedi-reads";
import * as tokenUploads from "@tedix/auth/connection-token-uploads";
import * as apiKeyCredential from "./api-key-credential";
import * as tenantResolution from "./connection-tenant-resolution";
import * as templates from "./provider-template";
import * as management from "../../../lib/descope-management";
import { apiKeyContext, userContext } from "../../test-context";
import { createProviderFromMcp } from "./provider-management";
import { deleteProvider, updateProviderMetadata } from "./provider-metadata";
import { createTediProvider, storeTediApiKey } from "./tedi-providers";
import { createProvider } from "./provider-create-direct";

const router = {
	deleteProvider,
	updateProviderMetadata,
	createProvider,
	createProviderFromMcp,
	createTediProvider,
	storeTediApiKey,
};
afterEach(() => vi.restoreAllMocks());

describe("organization-owned providers", () => {
	it.each(["deleteProvider", "updateProviderMetadata"] as const)(
		"allows only the owning admin to %s",
		async (method) => {
			const lookup = vi
				.spyOn(providers, "getConnectionProviderOwnershipForOrganization")
				.mockResolvedValue({
					appId: "owned",
					organizationId: "org-1",
					createdAt: "now",
				});
			vi.spyOn(
				providers,
				"deleteConnectionProviderOwnership",
			).mockResolvedValue();
			vi.spyOn(management, "getDescopeManagement").mockReturnValue({} as never);
			const remove = vi
				.spyOn(auth, "deleteConnectionProvider")
				.mockResolvedValue();
			const update = vi
				.spyOn(auth, "updateConnectionProviderMetadataWithId")
				.mockResolvedValue({ id: "owned" });
			const client = createRouterClient(router, {
				context: userContext({
					userRole: "admin",
					permissions: ["integrations:manage"],
				}),
			});
			await client[method]({ appId: "owned", name: "New name" });
			expect(lookup).toHaveBeenCalledWith(expect.anything(), "owned", "org-1");
			expect(
				method === "deleteProvider" ? remove : update,
			).toHaveBeenCalledOnce();
		},
	);
	it("clears the outbound app logo when the owning admin sends null", async () => {
		vi.spyOn(
			providers,
			"getConnectionProviderOwnershipForOrganization",
		).mockResolvedValue({
			appId: "owned",
			organizationId: "org-1",
			createdAt: "now",
		});
		const app = {
			id: "owned",
			name: "Custom MCP server",
			logo: "https://example.com/logo.png",
			clientId: "existing-client",
		};
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json({ app }))
			.mockResolvedValueOnce(Response.json({ app: { ...app, logo: "" } }));
		const context = userContext({
			userRole: "admin",
			permissions: ["integrations:manage"],
		});
		const client = createRouterClient(router, {
			context: {
				...context,
				env: {
					...context.env,
					DESCOPE_PROJECT_ID: "project",
					DESCOPE_MANAGEMENT_KEY: "test-key",
					DESCOPE_BASE_URL: "https://auth.example.com",
				},
			},
		});

		await client.updateProviderMetadata({ appId: app.id, logo: null });

		expect(fetchMock).toHaveBeenNthCalledWith(
			2,
			"https://auth.example.com/v1/mgmt/outbound/app/update",
			expect.objectContaining({
				body: JSON.stringify({ app: { ...app, logo: "" } }),
			}),
		);
	});
	it.each(["deleteProvider", "updateProviderMetadata"] as const)(
		"rejects foreign and unowned providers before %s",
		async (method) => {
			vi.spyOn(
				providers,
				"getConnectionProviderOwnershipForOrganization",
			).mockResolvedValue(undefined);
			const remove = vi.spyOn(auth, "deleteConnectionProvider");
			const update = vi.spyOn(auth, "updateConnectionProviderMetadataWithId");
			const client = createRouterClient(router, {
				context: userContext({
					userRole: "admin",
					permissions: ["integrations:manage"],
				}),
			});
			for (const appId of ["foreign", "legacy"])
				await expect(
					client[method]({ appId, name: "Hijack" }),
				).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(remove).not.toHaveBeenCalled();
			expect(update).not.toHaveBeenCalled();
		},
	);
	it.each(["deleteProvider", "updateProviderMetadata"] as const)(
		"keeps platform access to unowned providers for %s",
		async (method) => {
			const lookup = vi.spyOn(
				providers,
				"getConnectionProviderOwnershipForOrganization",
			);
			vi.spyOn(
				providers,
				"deleteConnectionProviderOwnership",
			).mockResolvedValue();
			vi.spyOn(management, "getDescopeManagement").mockReturnValue({} as never);
			vi.spyOn(auth, "deleteConnectionProvider").mockResolvedValue();
			vi.spyOn(
				auth,
				"updateConnectionProviderMetadataWithId",
			).mockResolvedValue({ id: "legacy" });
			const client = createRouterClient(router, {
				context: apiKeyContext({ scopes: ["platform:admin", "apps:write"] }),
			});
			await client[method]({ appId: "legacy", name: "Updated" });
			expect(lookup).not.toHaveBeenCalled();
		},
	);
	it("does not let a non-admin with integration permissions manage an owned provider", async () => {
		const client = createRouterClient(router, {
			context: userContext({
				userRole: "member",
				permissions: ["integrations:manage"],
			}),
		});
		await expect(
			client.deleteProvider({ appId: "owned" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("records the creating organization for generated provider ids", async () => {
		vi.spyOn(auth, "createConnectionProvider").mockResolvedValue({
			id: "new-provider",
		});
		const record = vi
			.spyOn(providers, "createConnectionProviderOwnership")
			.mockResolvedValue();
		const client = createRouterClient(router, {
			context: userContext({
				userRole: "admin",
				permissions: ["integrations:manage"],
			}),
		});
		await client.createProvider({ name: "New", type: "api_key" });
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: "new-provider",
			organizationId: "org-1",
		});
	});
});

describe("MCP provider ownership", () => {
	it("refuses a foreign or unowned explicit id before provisioning", async () => {
		vi.spyOn(
			providers,
			"getConnectionProviderOwnershipForOrganization",
		).mockResolvedValue(undefined);
		const upsert = vi.spyOn(auth, "upsertConnectionProviderWithId");
		const client = createRouterClient(router, {
			context: userContext({
				userRole: "admin",
				permissions: ["integrations:manage"],
			}),
		});
		await expect(
			client.createProviderFromMcp({
				id: "foreign",
				mcpEndpointUrl: "https://mcp.example.com",
				connectionType: "api_key",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(upsert).not.toHaveBeenCalled();
	});
	it("gives new tenant MCP providers unique ids and records ownership", async () => {
		vi.spyOn(templates, "resolveConnectionProviderTemplate").mockResolvedValue(
			undefined,
		);
		const upsert = vi
			.spyOn(auth, "upsertConnectionProviderWithId")
			.mockImplementation(async (id) => ({ id, status: "created" }));
		const record = vi
			.spyOn(providers, "createConnectionProviderOwnership")
			.mockResolvedValue();
		const client = createRouterClient(router, {
			context: userContext({
				userRole: "admin",
				permissions: ["integrations:manage"],
			}),
		});
		const result = await client.createProviderFromMcp({
			mcpEndpointUrl: "https://mcp.example.com",
			connectionType: "api_key",
		});
		expect(upsert).toHaveBeenCalledWith(
			result.appId,
			expect.anything(),
			expect.anything(),
		);
		expect(result.appId).not.toBe("mcp-example-com");
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: result.appId,
			organizationId: "org-1",
		});
	});
	it("does not claim legacy providers updated by platform provisioning", async () => {
		vi.spyOn(templates, "resolveConnectionProviderTemplate").mockResolvedValue(
			undefined,
		);
		vi.spyOn(auth, "upsertConnectionProviderWithId").mockResolvedValue({
			id: "legacy",
			status: "updated",
		});
		const record = vi.spyOn(providers, "createConnectionProviderOwnership");
		const client = createRouterClient(router, {
			context: apiKeyContext({ scopes: ["platform:admin", "apps:write"] }),
		});
		await client.createProviderFromMcp({
			id: "legacy",
			mcpEndpointUrl: "https://mcp.example.com",
			connectionType: "api_key",
		});
		expect(record).not.toHaveBeenCalled();
	});
	it("does not provision or claim a dry-run provider", async () => {
		vi.spyOn(templates, "resolveConnectionProviderTemplate").mockResolvedValue(
			undefined,
		);
		const upsert = vi.spyOn(auth, "upsertConnectionProviderWithId");
		const record = vi.spyOn(providers, "createConnectionProviderOwnership");
		const client = createRouterClient(router, {
			context: userContext({
				userRole: "admin",
				permissions: ["integrations:manage"],
			}),
		});
		await client.createProviderFromMcp({
			dryRun: true,
			mcpEndpointUrl: "https://mcp.example.com",
			connectionType: "api_key",
		});
		expect(upsert).not.toHaveBeenCalled();
		expect(record).not.toHaveBeenCalled();
	});
	it("records tedi-created providers against the resolved organization", async () => {
		vi.spyOn(tenantResolution, "resolveTediTenantId").mockResolvedValue({
			organizationId: "org-1",
			descopeTenantId: "tenant-1",
		});
		vi.spyOn(auth, "createConnectionProvider").mockResolvedValue({
			id: "tedi-provider",
		});
		const record = vi
			.spyOn(providers, "createConnectionProviderOwnership")
			.mockResolvedValue();
		const insert = vi.spyOn(audit, "insertAuditEvent").mockResolvedValue("a");
		const client = createRouterClient(router, {
			context: {
				...apiKeyContext({ headers: { "X-Service-Binding": "true" } }),
				tediScopes: ["apps:write"],
			},
		});
		await client.createTediProvider({
			tediId: "00000000-0000-4000-8000-000000000001",
			name: "Tedi",
			type: "api_key",
		});
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: "tedi-provider",
			organizationId: "org-1",
		});
		expect(insert).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "connection.tedi_provider.created",
				metadata: {
					providerId: "tedi-provider",
					tediId: "00000000-0000-4000-8000-000000000001",
				},
			}),
		);
	});
	it("audits a stored tedi API key without the key material", async () => {
		vi.spyOn(tenantResolution, "resolveTediTenantId").mockResolvedValue({
			organizationId: "org-1",
			descopeTenantId: "tenant-1",
		});
		vi.spyOn(apiKeyCredential, "composeApiKeyCredential").mockResolvedValue(
			"sk-secret-value",
		);
		vi.spyOn(tokenUploads, "uploadTenantApiKeyToken").mockResolvedValue();
		vi.spyOn(management, "getDescopeManagement").mockReturnValue(
			{} as ReturnType<typeof management.getDescopeManagement>,
		);
		const insert = vi.spyOn(audit, "insertAuditEvent").mockResolvedValue("a");
		const client = createRouterClient(router, {
			context: {
				...apiKeyContext({ headers: { "X-Service-Binding": "true" } }),
				tediScopes: ["apps:write"],
			},
		});
		await client.storeTediApiKey({
			tediId: "00000000-0000-4000-8000-000000000001",
			providerId: "provider-1",
			apiKey: "sk-secret-value",
		});
		expect(insert).toHaveBeenCalledOnce();
		const event = insert.mock.calls[0]?.[1];
		expect(event).toMatchObject({
			organizationId: "org-1",
			action: "connection.tedi_provider.api_key_stored",
			resourceId: "provider-1",
			metadata: {
				providerId: "provider-1",
				tediId: "00000000-0000-4000-8000-000000000001",
			},
		});
		expect(JSON.stringify(event)).not.toContain("sk-secret-value");
	});
	it("answers a tedi in another organization exactly like a missing tedi", async () => {
		const lookup = vi.spyOn(tediReads, "getTediOrganizationId");
		const create = vi.spyOn(auth, "createConnectionProvider");
		const client = createRouterClient(router, {
			context: {
				...apiKeyContext({ headers: { "X-Service-Binding": "true" } }),
				tediScopes: ["apps:write"],
			},
		});
		const attempt = (orgId: string | null) => {
			lookup.mockResolvedValueOnce(orgId);
			return client
				.createTediProvider({
					tediId: "00000000-0000-4000-8000-000000000001",
					name: "Tedi",
					type: "api_key",
				})
				.catch((error: { code: string; message: string }) => ({
					code: error.code,
					message: error.message,
				}));
		};
		const missing = await attempt(null);
		expect(missing).toMatchObject({ code: "NOT_FOUND" });
		expect(await attempt("org-2")).toEqual(missing);
		expect(create).not.toHaveBeenCalled();
	});
});
