import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import * as providers from "@tedix/db/queries/connection-providers";
import * as audit from "@tedix/db/queries/audit/write";
import * as sharedConnections from "@tedix/db/queries/shared-connection-records";
import * as auth from "@tedix/auth/connection-providers";
import * as tediReads from "@tedix/db/queries/tedi-reads";
import * as tokenUploads from "@tedix/auth/connection-token-uploads";
import * as apiKeyCredential from "./api-key-credential";
import * as tenantResolution from "./connection-tenant-resolution";
import * as templates from "./provider-template";
import * as management from "../../../lib/descope-management";
import { apiKeyContext, userContext } from "../../test-context";
import { createProviderFromMcp } from "./provider-create-mcp";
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
const admin = userContext({
	userRole: "admin",
	permissions: ["integrations:manage"],
});
const platform = apiKeyContext({ scopes: ["platform:admin", "apps:write"] });
const tedi = {
	...apiKeyContext({ headers: { "X-Service-Binding": "true" } }),
	tediScopes: ["apps:write"],
};
const ownedProvider = {
	appId: "owned",
	organizationId: "org-1",
	createdAt: "now",
};
const mcpInput = {
	mcpEndpointUrl: "https://mcp.example.com",
	connectionType: "api_key",
} as const;
const tediProviderInput = {
	tediId: "00000000-0000-4000-8000-000000000001",
	name: "Tedi",
	type: "api_key",
} as const;

function mockOwnedProvider() {
	vi.spyOn(
		providers,
		"getConnectionProviderOwnershipForOrganization",
	).mockImplementation(async (_db, appId, organizationId) =>
		appId === ownedProvider.appId &&
		organizationId === ownedProvider.organizationId
			? ownedProvider
			: undefined,
	);
}

afterEach(() => vi.restoreAllMocks());

describe("organization-owned providers", () => {
	beforeEach(mockOwnedProvider);

	it("lets the owning admin delete a provider and remove its ownership record", async () => {
		vi.spyOn(management, "getDescopeManagement").mockReturnValue({} as never);
		const remove = vi
			.spyOn(auth, "deleteConnectionProvider")
			.mockResolvedValue();
		const releaseOwnership = vi
			.spyOn(providers, "deleteConnectionProviderOwnership")
			.mockResolvedValue();
		const client = createRouterClient(router, { context: admin });

		await client.deleteProvider({ appId: ownedProvider.appId });

		expect(remove).toHaveBeenCalledWith(expect.anything(), ownedProvider.appId);
		expect(releaseOwnership).toHaveBeenCalledWith(
			admin.db,
			ownedProvider.appId,
		);
	});

	it("clears the outbound app logo when the owning admin sends null", async () => {
		const app = {
			id: ownedProvider.appId,
			name: "Custom MCP server",
			logo: "https://example.com/logo.png",
			clientId: "existing-client",
		};
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json({ app }))
			.mockResolvedValueOnce(Response.json({ app: { ...app, logo: "" } }));
		const client = createRouterClient(router, {
			context: {
				...admin,
				env: {
					...admin.env,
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
		"denies a foreign admin before %s",
		async (method) => {
			const remove = vi.spyOn(auth, "deleteConnectionProvider");
			const update = vi.spyOn(auth, "updateConnectionProviderMetadataWithId");
			const client = createRouterClient(router, {
				context: { ...admin, organizationId: "org-2" },
			});

			await expect(
				client[method]({ appId: ownedProvider.appId, name: "Hijack" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(remove).not.toHaveBeenCalled();
			expect(update).not.toHaveBeenCalled();
		},
	);
	it.each(["deleteProvider", "updateProviderMetadata"] as const)(
		"keeps platform access to unowned providers for %s",
		async (method) => {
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
				context: platform,
			});
			await expect(
				client[method]({ appId: "legacy", name: "Updated" }),
			).resolves.toMatchObject({ success: true });
		},
	);
	it("does not let a non-admin with integration permissions manage an owned provider", async () => {
		const client = createRouterClient(router, {
			context: { ...admin, userRole: "member" },
		});
		await expect(
			client.deleteProvider({ appId: ownedProvider.appId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("records the creating organization for generated provider ids", async () => {
		vi.spyOn(auth, "createConnectionProvider").mockResolvedValue({
			id: "new-provider",
		});
		const record = vi
			.spyOn(providers, "createConnectionProviderOwnership")
			.mockResolvedValue();
		const client = createRouterClient(router, { context: admin });
		await client.createProvider({ name: "New", type: "api_key" });
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: "new-provider",
			organizationId: "org-1",
		});
	});
});

describe("MCP provider ownership", () => {
	beforeEach(() => {
		mockOwnedProvider();
		vi.spyOn(templates, "resolveConnectionProviderTemplate").mockResolvedValue(
			undefined,
		);
	});

	it("refuses a foreign provider id before provisioning", async () => {
		const upsert = vi.spyOn(auth, "upsertConnectionProviderWithId");
		const client = createRouterClient(router, {
			context: { ...admin, organizationId: "org-2" },
		});
		await expect(
			client.createProviderFromMcp({ ...mcpInput, id: ownedProvider.appId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(upsert).not.toHaveBeenCalled();
	});
	it("creates API-key MCP providers for owners with unique ids Descope accepts", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const { id } = JSON.parse(String(init?.body)) as { id: string };
			if (id.length > 30) {
				return Response.json(
					{ errorMessage: "Provider IDs may contain at most 30 characters" },
					{ status: 400 },
				);
			}
			return Response.json({ app: { id } });
		});
		const record = vi
			.spyOn(providers, "createConnectionProviderOwnership")
			.mockResolvedValue();
		const owner = { ...admin, userRole: "owner" };
		const client = createRouterClient(router, { context: owner });
		const first = await client.createProviderFromMcp(mcpInput);
		const second = await createRouterClient(router, {
			context: { ...owner, organizationId: "org-2" },
		}).createProviderFromMcp(mcpInput);

		expect(first.status).toBe("created");
		expect(first.appId).not.toBe(second.appId);
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: first.appId,
			organizationId: "org-1",
		});
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: second.appId,
			organizationId: "org-2",
		});
	});
	it("explains a credential store rejection without exposing its response", async () => {
		vi.spyOn(auth, "upsertConnectionProviderWithId").mockRejectedValue(
			new Error("Raw upstream response"),
		);
		const record = vi.spyOn(providers, "createConnectionProviderOwnership");
		const client = createRouterClient(router, { context: admin });

		await expect(client.createProviderFromMcp(mcpInput)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: expect.stringContaining("could not save this MCP server"),
		});
		expect(record).not.toHaveBeenCalled();
	});
	it("does not claim legacy providers updated by platform provisioning", async () => {
		vi.spyOn(auth, "upsertConnectionProviderWithId").mockResolvedValue({
			id: "legacy",
			status: "updated",
		});
		const record = vi.spyOn(providers, "createConnectionProviderOwnership");
		const client = createRouterClient(router, { context: platform });
		await client.createProviderFromMcp({ ...mcpInput, id: "legacy" });
		expect(record).not.toHaveBeenCalled();
	});
	it("does not provision or claim a dry-run provider", async () => {
		const upsert = vi.spyOn(auth, "upsertConnectionProviderWithId");
		const record = vi.spyOn(providers, "createConnectionProviderOwnership");
		const client = createRouterClient(router, { context: admin });
		await client.createProviderFromMcp({ ...mcpInput, dryRun: true });
		expect(upsert).not.toHaveBeenCalled();
		expect(record).not.toHaveBeenCalled();
	});
});

describe("tedi provider ownership", () => {
	const client = createRouterClient(router, { context: tedi });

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
		await client.createTediProvider(tediProviderInput);
		expect(record).toHaveBeenCalledWith(expect.anything(), {
			appId: "tedi-provider",
			organizationId: "org-1",
		});
		expect(insert).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "connection.tedi_provider.created",
				resourceId: "tedi-provider",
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
		const record = vi
			.spyOn(sharedConnections, "updateSharedConnections")
			.mockResolvedValue();
		await client.storeTediApiKey({
			tediId: tediProviderInput.tediId,
			providerId: "provider-1",
			apiKey: "sk-secret-value",
		});
		expect(record).toHaveBeenCalledWith(expect.anything(), "org-1", {
			connected: ["provider-1"],
		});
		expect(insert).toHaveBeenCalledOnce();
		const event = insert.mock.calls[0]?.[1];
		expect(event).toMatchObject({
			organizationId: "org-1",
			action: "connection.tedi_provider.api_key_stored",
			resourceId: "provider-1",
			metadata: {
				providerId: "provider-1",
				tediId: tediProviderInput.tediId,
			},
		});
		expect(JSON.stringify(event)).not.toContain("sk-secret-value");
	});
	it("answers a tedi in another organization exactly like a missing tedi", async () => {
		const lookup = vi.spyOn(tediReads, "getTediOrganizationId");
		const create = vi.spyOn(auth, "createConnectionProvider");
		const attempt = (orgId: string | null) => {
			lookup.mockResolvedValueOnce(orgId);
			return client
				.createTediProvider(tediProviderInput)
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
