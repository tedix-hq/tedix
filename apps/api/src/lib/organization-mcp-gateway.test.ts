import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	ensureOrganizationUnifiedGateway,
	renameOrganizationUnifiedGateway,
} from "./organization-mcp-gateway";
import { OrganizationGatewaySlugConflictError } from "./organization-mcp-gateway-slug";
import { resolveTediAihClientScopesForApp } from "./tedi-aih-scopes";

const mocks = vi.hoisted(() => ({
	createApp: vi.fn(),
	getAppBySlugForOrg: vi.fn(),
	isAppSlugTaken: vi.fn(),
	getTedisByOrganization: vi.fn(),
	getManagementClient: vi.fn(),
	getAssignedAppRoles: vi.fn(),
	grantAppOperator: vi.fn(),
	grantAppObserver: vi.fn(),
	revokeAppAccess: vi.fn(),
	syncTediAihClientForAssignment: vi.fn(),
	loadAllDescopeMcpServers: vi.fn(),
	registerDescopeMcpResource: vi.fn(),
	updateApp: vi.fn(),
	updateDescopeMcpServer: vi.fn(),
	runToolSchemaSync: vi.fn(),
}));

vi.mock("../services/tool-schema-sync", () => ({
	runToolSchemaSync: mocks.runToolSchemaSync,
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/app-records")>()),
	createApp: mocks.createApp,
	updateApp: mocks.updateApp,
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/apps")>()),
	getAppBySlugForOrg: mocks.getAppBySlugForOrg,
}));

vi.mock(
	"@tedix/db/queries/app-reference-maintenance",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/app-reference-maintenance")
		>()),
		isAppSlugTaken: mocks.isAppSlugTaken,
	}),
);

vi.mock("@tedix/db/queries/tedi-roster", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-roster")>()),
	getTedisByOrganization: mocks.getTedisByOrganization,
}));

vi.mock("@tedix/auth/aih-mcp-server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/aih-mcp-server")>()),
	loadAllDescopeMcpServers: mocks.loadAllDescopeMcpServers,
	registerDescopeMcpResource: mocks.registerDescopeMcpResource,
	updateDescopeMcpServer: mocks.updateDescopeMcpServer,
}));

vi.mock("@tedix/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/client")>()),
	getManagementClient: mocks.getManagementClient,
}));

vi.mock("@tedix/auth/fga", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/fga")>()),
	getAssignedAppRoles: mocks.getAssignedAppRoles,
}));

vi.mock("@tedix/auth/fga-app-access", () => ({
	grantAppOperator: mocks.grantAppOperator,
	grantAppObserver: mocks.grantAppObserver,
	revokeAppAccess: mocks.revokeAppAccess,
}));

vi.mock("../services/tedi-mcp-access", async (importOriginal) => ({
	...(await importOriginal<typeof import("../services/tedi-mcp-access")>()),
	syncTediAihClientForAssignment: mocks.syncTediAihClientForAssignment,
}));

const ENV = {
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "management-key",
} as CloudflareEnv;

const INPUT = {
	organizationId: "org-1",
	organizationName: "Acme",
	organizationSlug: "acme",
};
const DB = {} as never;
const APP = {
	id: "app-1",
	organizationId: INPUT.organizationId,
	name: "Acme Unified MCP",
	slug: "acme-unified",
	metadata: {},
};
const RESOURCE = { id: "MS-new", name: APP.name, tags: ["app:acme-unified"] };
const MCP_URL = "https://acme-unified.mcp.tedix.dev/mcp";

describe("ensureOrganizationUnifiedGateway", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.getAppBySlugForOrg.mockResolvedValue(APP);
		mocks.createApp.mockResolvedValue(APP);
		mocks.updateApp.mockResolvedValue(APP);
		mocks.getTedisByOrganization.mockResolvedValue([
			{ id: "tedi-1", slug: "tedi-first", descopeUserId: "DU-first" },
		]);
		mocks.getManagementClient.mockReturnValue({});
		mocks.getAssignedAppRoles.mockResolvedValue({});
		mocks.syncTediAihClientForAssignment.mockResolvedValue({
			status: "created",
		});
		mocks.loadAllDescopeMcpServers.mockResolvedValue([]);
		mocks.registerDescopeMcpResource.mockResolvedValue(RESOURCE);
	});

	it("creates a non-discoverable shell, registers AIH, then makes the gateway ready", async () => {
		mocks.getAppBySlugForOrg.mockResolvedValue(null);

		await expect(
			ensureOrganizationUnifiedGateway(DB, ENV, INPUT),
		).resolves.toEqual({
			appId: "app-1",
			descopeResourceId: "MS-new",
			gatewaySlug: "acme-unified",
			mcpUrl: MCP_URL,
		});

		const createInput = mocks.createApp.mock.calls[0]?.[1];
		expect(createInput).toMatchObject({
			visibility: "private",
			metadata: { mcpConfig: { provisioningStatus: "pending" } },
		});
		expect(createInput.metadata.mcpConfig).not.toHaveProperty("codeMode");

		// The operator tedi of a new gateway may open files, without admin
		// rights, and no tool requires more or less than before.
		const { metadata } = mocks.updateApp.mock.calls.at(-1)?.[2];
		const scopes = (role: "operator" | "observer") =>
			resolveTediAihClientScopesForApp({
				app: { metadata },
				role,
				tedi: { mcpCapabilityProfile: "standard" },
			});
		expect(scopes("operator")).toContain("mcp:apps.read");
		expect(scopes("operator").filter((s) => s.endsWith(".admin"))).toEqual([]);
		expect(scopes("observer")).not.toContain("mcp:apps.read");
		const { file_reads: _, ...before } = metadata.mcpConfig.toolScopes;
		for (const [toolId, endpoint, writeCapability] of [
			["get_os_output", "osWorkspaces/outputs/get", "read"],
			["list_apps", "apps/list", "read"],
			["update_app", "apps/update", "write"],
			["delete_app", "apps/delete", "destructive"],
		])
			for (const namespace of ["apps", "osWorkspaces"]) {
				const required = (toolScopes: Record<string, string[]>) =>
					resolveMcpToolRequiredScopes(
						{
							toolId,
							toolTypeId: "rpc",
							writeCapability,
							config: { transport: "rpc", endpoint },
						} as never,
						namespace,
						{ toolScopes },
					);
				expect(required(metadata.mcpConfig.toolScopes)).toEqual(
					required(before),
				);
			}
		expect(mocks.registerDescopeMcpResource).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				audienceWhitelist: [MCP_URL],
				tags: expect.arrayContaining(RESOURCE.tags),
			}),
		);
		expect(mocks.updateApp.mock.calls[0]?.[2].metadata.mcpConfig).toMatchObject(
			{
				authMode: "authenticated",
				codeMode: true,
				expectedAudience: MCP_URL,
				descopeResourceId: "MS-new",
				provisioningStatus: "ready",
				aggregateTedis: [{ slug: "tedi-first", surface: "full" }],
			},
		);
		expect(mocks.grantAppOperator).toHaveBeenCalledWith(
			expect.anything(),
			"DU-first",
			"app-1",
		);
		expect(
			mocks.syncTediAihClientForAssignment.mock.calls[0]?.[0],
		).toMatchObject({
			tedi: { id: "tedi-1" },
			app: { id: "app-1" },
			role: "operator",
		});
	});

	it("keeps the gateway pending after failed credential sync and reuses the grant on retry", async () => {
		mocks.getAppBySlugForOrg.mockResolvedValueOnce(null);
		mocks.getAssignedAppRoles
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({ "app-1": "operator" });
		mocks.loadAllDescopeMcpServers
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([RESOURCE]);
		mocks.updateDescopeMcpServer.mockResolvedValue(RESOURCE);
		mocks.syncTediAihClientForAssignment.mockResolvedValueOnce({
			status: "skipped",
			reason: "missing credentials",
		});

		await expect(
			ensureOrganizationUnifiedGateway(DB, ENV, INPUT),
		).rejects.toThrow("First tedi MCP access was not provisioned");
		expect(mocks.updateApp).not.toHaveBeenCalled();

		await ensureOrganizationUnifiedGateway(DB, ENV, INPUT);
		expect(mocks.createApp).toHaveBeenCalledOnce();
		expect(mocks.registerDescopeMcpResource).toHaveBeenCalledOnce();
		expect(mocks.grantAppOperator).toHaveBeenCalledOnce();
		expect(mocks.syncTediAihClientForAssignment).toHaveBeenCalledTimes(2);
		expect(mocks.updateApp).toHaveBeenCalledOnce();
	});

	it("preserves an explicit manual assignment policy", async () => {
		mocks.getAppBySlugForOrg.mockResolvedValue({
			...APP,
			metadata: { mcpConfig: { assignmentConfig: { mode: "manual" } } },
		});

		await ensureOrganizationUnifiedGateway(DB, ENV, INPUT);
		expect(
			mocks.updateApp.mock.calls[0]?.[2].metadata.mcpConfig.assignmentConfig,
		).toEqual({ mode: "manual" });
		expect(mocks.getAssignedAppRoles).not.toHaveBeenCalled();
		expect(mocks.syncTediAihClientForAssignment).not.toHaveBeenCalled();
	});

	it.each([
		{ total: 1, failed: 1 },
		{ total: 0, failed: 0 },
	])(
		"does not mark a local gateway ready when projection fails: %j",
		async (result) => {
			mocks.runToolSchemaSync.mockResolvedValue(result);
			const localEnv = {
				ENVIRONMENT: "development",
				DESCOPE_PROJECT_ID: "local-development-disabled",
				TEDIX_LOCAL_DEMO_ENABLED: "true",
				MCP_URL: "http://localhost:3000",
			} as CloudflareEnv;
			await expect(
				ensureOrganizationUnifiedGateway(DB, localEnv, INPUT),
			).rejects.toThrow("Failed to provision local workspace tools");
			expect(mocks.updateApp).not.toHaveBeenCalled();
		},
	);

	it("refuses to reuse a globally colliding app slug", async () => {
		mocks.getAppBySlugForOrg.mockResolvedValue(null);
		mocks.isAppSlugTaken.mockResolvedValue(true);

		await expect(
			ensureOrganizationUnifiedGateway(DB, ENV, INPUT),
		).rejects.toBeInstanceOf(OrganizationGatewaySlugConflictError);
		expect(mocks.isAppSlugTaken).toHaveBeenCalledWith(DB, APP.slug, {
			exceptOrganizationId: INPUT.organizationId,
		});
		expect(mocks.createApp).not.toHaveBeenCalled();
		expect(mocks.loadAllDescopeMcpServers).not.toHaveBeenCalled();
	});
});

describe("renameOrganizationUnifiedGateway", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("refuses a destination handle owned by another organization before writing", async () => {
		mocks.getAppBySlugForOrg.mockResolvedValueOnce(APP);
		mocks.isAppSlugTaken.mockResolvedValue(true);
		await expect(
			renameOrganizationUnifiedGateway(DB, ENV, {
				organizationId: INPUT.organizationId,
				organizationName: "Globex",
				currentGatewaySlug: APP.slug,
				nextOrganizationSlug: "globex",
			}),
		).rejects.toBeInstanceOf(OrganizationGatewaySlugConflictError);
		expect(mocks.updateApp).not.toHaveBeenCalled();
	});
});
