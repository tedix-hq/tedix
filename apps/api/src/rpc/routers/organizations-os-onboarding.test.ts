import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { completeOsOnboardingContract } from "./organizations-os-onboarding";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

const mocks = vi.hoisted(() => ({
	installDefaultWorkApps: vi.fn(),
	checkSlugAvailable: vi.fn(),
	emitAuditEvent: vi.fn(),
	getMemberByUserId: vi.fn(),
	getOrganizationById: vi.fn(),
	getOrganizationAggregatorGateways: vi.fn(),
	ensureOrganizationUnifiedGateway: vi.fn(),
	autoProvisionFirstTedi: vi.fn(),
	updateOrganization: vi.fn(),
	patchTenant: vi.fn(),
	loadDescopeUser: vi.fn(),
	deleteTenant: vi.fn(),
	retireOrganization: vi.fn(),
	getAppsByOrganization: vi.fn(),
	deleteApp: vi.fn(),
	deleteMcpServerRegistration: vi.fn(),
	loadAllDescopeMcpServers: vi.fn(),
	deleteOrganizationWorkspaceDocuments: vi.fn(),
	purgeOrganizationStorage: vi.fn(),
}));

vi.mock("../../services/deletion-inventory", async (load) => ({
	...(await load<typeof import("../../services/deletion-inventory")>()),
	deleteOrganizationWorkspaceDocuments:
		mocks.deleteOrganizationWorkspaceDocuments,
}));

vi.mock("../../services/default-work-apps", () => ({
	installDefaultWorkApps: mocks.installDefaultWorkApps,
}));

vi.mock("../../services/organization-storage-purge", () => ({
	purgeOrganizationStorage: mocks.purgeOrganizationStorage,
}));

vi.mock("@tedix/auth/client", async (load) => ({
	...(await load<typeof import("@tedix/auth/client")>()),
	getManagementClient: () => ({
		management: {
			tenant: { patchTenant: mocks.patchTenant, delete: mocks.deleteTenant },
			user: { loadByUserId: mocks.loadDescopeUser },
		},
	}),
}));
vi.mock("@tedix/db/queries/apps", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/apps")>()),
	getAppsByOrganization: mocks.getAppsByOrganization,
}));

vi.mock("@tedix/db/queries/app-records", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/app-records")>()),
	deleteApp: mocks.deleteApp,
}));
vi.mock("../../lib/provider-facts-cache", async (load) => ({
	...(await load<typeof import("../../lib/provider-facts-cache")>()),
	deleteMcpServerRegistration: mocks.deleteMcpServerRegistration,
}));
vi.mock("@tedix/auth/aih-mcp-server", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-mcp-server")>()),
	loadAllDescopeMcpServers: mocks.loadAllDescopeMcpServers,
}));
vi.mock("@tedix/auth/fga-app-access", async (load) => ({
	...(await load<typeof import("@tedix/auth/fga-app-access")>()),
	deleteAllAppRelations: vi.fn(),
}));

vi.mock("../../lib/tedi-provisioning", () => ({
	autoProvisionFirstTedi: mocks.autoProvisionFirstTedi,
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: mocks.getMemberByUserId,
}));
vi.mock("@tedix/db/queries/member-memberships", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/member-memberships")
	>()),
	getOrganizationAggregatorGateways: mocks.getOrganizationAggregatorGateways,
}));

vi.mock("../../lib/organization-mcp-gateway", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../lib/organization-mcp-gateway")
	>()),
	ensureOrganizationUnifiedGateway: mocks.ensureOrganizationUnifiedGateway,
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
	isSlugAvailable: mocks.checkSlugAvailable,
	updateOrganization: mocks.updateOrganization,
	retireOrganization: mocks.retireOrganization,
}));

vi.mock("../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../audit-helpers")>()),
	emitAuditEvent: mocks.emitAuditEvent,
}));

const { userContext, apiKeyContext } = bindTestContexts({
	organizationId: null,
	url: "https://api.tedix.test/rpc/organizations",
	user: { tenantId: null, claims: { email: "new-user@example.com" } },
	apiKey: { keyOrganizationId: ORGANIZATION_ID, scopes: ["apps:write"] },
});

const ONBOARDING = {
	organizationId: ORGANIZATION_ID,
	name: "Acme Studio",
	slug: "acme-studio",
};
const FORCE_DELETE = { organizationId: ORGANIZATION_ID, force: true };
const mcpApp = (id: string, descopeResourceId: string) => ({
	id,
	metadata: { mcpConfig: { descopeResourceId } },
});
const providerFailure = (errorCode: string, errorDescription?: string) => ({
	ok: false,
	error: { errorCode, errorDescription },
});

async function clientFor(context = userContext()) {
	const { organizationsContractRouter } = await import("./organizations");
	return createRouterClient(organizationsContractRouter, { context });
}

function platformAdminContext() {
	const context = userContext();
	context.user!.roles = ["platform-admin"];
	context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
	return context;
}

describe("organizations.completeOsOnboarding", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.installDefaultWorkApps.mockResolvedValue({
			workspaceId: "11111111-1111-4111-8111-111111111111",
		});
		mocks.loadAllDescopeMcpServers.mockResolvedValue([{ id: "MS-one" }]);
		mocks.getAppsByOrganization.mockResolvedValue([]);
		mocks.deleteApp.mockResolvedValue(true);
		mocks.deleteMcpServerRegistration.mockResolvedValue(undefined);
		mocks.patchTenant.mockResolvedValue({ ok: true });
		mocks.deleteTenant.mockResolvedValue({ ok: true });
		mocks.retireOrganization.mockResolvedValue({ id: ORGANIZATION_ID });
		mocks.getOrganizationById.mockResolvedValue({
			id: ORGANIZATION_ID,
			name: "Personal Workspace",
			slug: "personal-a1b2c3d4",
			type: "personal",
			descopeTenantId: "personal_user-1",
			features: { maxApps: 1, sso: false },
			createdAt: "2026-08-17T00:00:00.000Z",
			updatedAt: "2026-08-17T00:00:00.000Z",
		});
		mocks.getMemberByUserId.mockResolvedValue({
			organizationId: ORGANIZATION_ID,
			descopeUserId: "user-1",
			role: "owner",
			status: "active",
		});
		mocks.checkSlugAvailable.mockResolvedValue(true);
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
		mocks.autoProvisionFirstTedi.mockResolvedValue({
			tediId: "tedi-default",
			slug: "tedi-default",
			name: "Example Tedi",
		});
		mocks.ensureOrganizationUnifiedGateway.mockResolvedValue({
			appId: "gateway-app-1",
			descopeResourceId: "MS-gateway-1",
			gatewaySlug: "acme-studio-unified",
			mcpUrl: "https://acme-studio-unified.mcp.tedix.dev/mcp",
		});
		mocks.updateOrganization.mockImplementation(
			async (_db: unknown, _id: string, updates: Record<string, unknown>) => ({
				id: ORGANIZATION_ID,
				type: "personal",
				descopeTenantId: "personal_user-1",
				createdAt: "2026-08-17T00:00:00.000Z",
				updatedAt: "2026-08-17T01:00:00.000Z",
				...updates,
			}),
		);
	});

	it.each(["update", "completeOsOnboarding"] as const)(
		"%s patches only the name and surfaces provider failures",
		async (operation) => {
			const context = userContext();
			Object.assign(context, {
				organizationId: ORGANIZATION_ID,
				userRole: "owner",
			});
			context.env.DESCOPE_PROJECT_ID = "P3fictional";
			context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
			context.user!.permissions = ["settings:manage"];
			const client = await clientFor(context);
			mocks.patchTenant.mockResolvedValueOnce(providerFailure("E_TEST"));
			const input = { ...ONBOARDING, slug: "personal-a1b2c3d4" };
			await expect(client[operation](input)).rejects.toThrow("E_TEST");
			await expect(client[operation](input)).resolves.toMatchObject({
				name: "Acme Studio",
			});
			expect(mocks.patchTenant).toHaveBeenCalledWith("personal_user-1", {
				name: "Acme Studio",
			});
		},
	);

	it("retains an organization after tenant deletion fails, then retires it on retry", async () => {
		const client = await clientFor(platformAdminContext());
		mocks.deleteTenant.mockResolvedValueOnce(providerFailure("E_TEST"));
		await expect(client.delete(FORCE_DELETE)).rejects.toThrow("E_TEST");
		expect(mocks.retireOrganization).not.toHaveBeenCalled();
		await expect(client.delete(FORCE_DELETE)).resolves.toMatchObject({
			success: true,
		});
		expect(mocks.retireOrganization).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		"deletes every app and provider entry on forced retirement (already retired: %s)",
		async (alreadyRetired) => {
			const context = platformAdminContext();
			const org = await mocks.getOrganizationById();
			if (alreadyRetired) org.metadata = { retiredAt: "2026-01-01T00:00:00Z" };
			let apps = [
				mcpApp("app-one", "MS-one"),
				mcpApp("app-two", "MS-two"),
				{ id: "app-local", metadata: null },
			];
			mocks.getAppsByOrganization.mockImplementation(async () => [...apps]);
			mocks.deleteApp.mockImplementation(async (_db, id) => {
				apps = apps.filter((app) => app.id !== id);
				return true;
			});
			const client = await clientFor(context);
			await expect(client.delete(FORCE_DELETE)).resolves.toEqual({
				success: true,
			});
			expect(mocks.getAppsByOrganization).toHaveBeenCalledWith(
				context.db,
				ORGANIZATION_ID,
			);
			expect(
				mocks.deleteMcpServerRegistration.mock.calls.map((call) => call[1]),
			).toEqual(["MS-one", "MS-two"]);
			expect(mocks.deleteApp.mock.calls.map((call) => call[1])).toEqual([
				"app-one",
				"app-two",
				"app-local",
			]);
			for (let i = 0; i < 2; i++) {
				expect(
					mocks.deleteMcpServerRegistration.mock.invocationCallOrder[i],
				).toBeLessThan(mocks.deleteApp.mock.invocationCallOrder[i]!);
			}
			if (alreadyRetired) {
				expect(mocks.retireOrganization).not.toHaveBeenCalled();
				expect(mocks.deleteTenant).not.toHaveBeenCalled();
			} else {
				expect(mocks.deleteApp.mock.invocationCallOrder[2]).toBeLessThan(
					mocks.deleteTenant.mock.invocationCallOrder[0]!,
				);
			}
			await expect(client.delete(FORCE_DELETE)).resolves.toEqual({
				success: true,
			});
			expect(mocks.deleteApp).toHaveBeenCalledTimes(3);
			expect(mocks.deleteMcpServerRegistration).toHaveBeenCalledTimes(2);
		},
	);

	it.each(["list", "provider", "row", "workspace"])(
		"keeps retirement retryable after %s cleanup fails",
		async (failure) => {
			mocks.getAppsByOrganization.mockResolvedValue([
				mcpApp("app-one", "MS-one"),
			]);
			const unavailable = new Error("cleanup unavailable");
			if (failure === "list")
				mocks.getAppsByOrganization.mockRejectedValueOnce(unavailable);
			if (failure === "provider")
				mocks.deleteMcpServerRegistration.mockRejectedValueOnce(unavailable);
			if (failure === "row") mocks.deleteApp.mockResolvedValueOnce(false);
			if (failure === "workspace")
				mocks.deleteOrganizationWorkspaceDocuments.mockRejectedValueOnce(
					unavailable,
				);
			const client = await clientFor(platformAdminContext());
			await expect(client.delete(FORCE_DELETE)).rejects.toThrow();
			expect(mocks.retireOrganization).not.toHaveBeenCalled();
			expect(mocks.deleteTenant).not.toHaveBeenCalled();
			if (failure === "list" || failure === "provider")
				expect(mocks.deleteApp).not.toHaveBeenCalled();
			await expect(client.delete(FORCE_DELETE)).resolves.toEqual({
				success: true,
			});
			expect(mocks.retireOrganization).toHaveBeenCalledOnce();
			if (failure === "workspace")
				expect(
					mocks.deleteOrganizationWorkspaceDocuments,
				).toHaveBeenCalledTimes(2);
		},
	);

	it("retries a failed D1 deletion after the provider entry is already absent", async () => {
		mocks.getAppsByOrganization.mockResolvedValue([
			mcpApp("app-one", "MS-one"),
		]);
		mocks.deleteApp.mockRejectedValueOnce(new Error("D1 unavailable"));
		const client = await clientFor(platformAdminContext());
		await expect(client.delete(FORCE_DELETE)).rejects.toThrow("D1 unavailable");
		mocks.deleteMcpServerRegistration.mockRejectedValue(
			new Error("resource absent"),
		);
		mocks.loadAllDescopeMcpServers.mockRejectedValueOnce(
			new Error("provider unavailable"),
		);
		await expect(client.delete(FORCE_DELETE)).rejects.toThrow(
			"provider unavailable",
		);
		expect(mocks.deleteApp).toHaveBeenCalledOnce();
		expect(mocks.retireOrganization).not.toHaveBeenCalled();
		mocks.loadAllDescopeMcpServers.mockResolvedValue([]);
		await expect(client.delete(FORCE_DELETE)).resolves.toEqual({
			success: true,
		});
		expect(mocks.deleteApp).toHaveBeenCalledTimes(2);
	});

	it("requires platform authority and exact confirmation before destructive storage cleanup", async () => {
		const input = {
			organizationId: ORGANIZATION_ID,
			confirmOrganizationId: ORGANIZATION_ID,
		};
		for (const context of [userContext(), apiKeyContext()]) {
			const client = await clientFor(context);
			await expect(client.purgeStorage(input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		const context = platformAdminContext();
		const client = await clientFor(context);
		await expect(
			client.purgeStorage({ ...input, confirmOrganizationId: "another-org" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.purgeOrganizationStorage).not.toHaveBeenCalled();
		const result = {
			operationId: "11111111-1111-4111-8111-111111111111",
			receipts: [],
			unresolved: [],
		};
		mocks.purgeOrganizationStorage.mockResolvedValueOnce(result);
		await expect(client.purgeStorage(input)).resolves.toEqual(result);
		expect(mocks.purgeOrganizationStorage).toHaveBeenCalledWith(
			context,
			ORGANIZATION_ID,
		);
	});

	it("enables the owner's existing organization without needing tenant context", async () => {
		const client = await clientFor();
		const features = { maxApps: 1, sso: false, os: true };
		await expect(
			client.completeOsOnboarding(ONBOARDING),
		).resolves.toMatchObject({
			id: ORGANIZATION_ID,
			name: "Acme Studio",
			slug: "acme-studio",
			features,
		});
		expect(mocks.updateOrganization).toHaveBeenCalledWith(
			expect.anything(),
			ORGANIZATION_ID,
			expect.objectContaining({ name: "Acme Studio", features }),
		);
		expect(mocks.installDefaultWorkApps).toHaveBeenCalledWith(
			expect.anything(),
			ORGANIZATION_ID,
			{ kind: "user", id: "user-1" },
		);
		expect(mocks.autoProvisionFirstTedi.mock.calls[0]?.[2]).toBe(
			ORGANIZATION_ID,
		);
		expect(mocks.ensureOrganizationUnifiedGateway.mock.calls[0]?.[2]).toEqual(
			expect.objectContaining({ organizationId: ORGANIZATION_ID }),
		);
		expect(mocks.emitAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "organization.os_onboarding_completed",
				organizationId: ORGANIZATION_ID,
			}),
		);
	});

	it("enables the existing personal workspace without a provider rename", async () => {
		const context = userContext();
		context.env.DESCOPE_PROJECT_ID = "P3fictional";
		context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
		mocks.patchTenant.mockResolvedValue(providerFailure("E073307"));
		const client = await clientFor(context);
		await expect(
			client.completeOsOnboarding({
				organizationId: ORGANIZATION_ID,
				name: "Personal Workspace",
				slug: "personal-a1b2c3d4",
			}),
		).resolves.toMatchObject({ features: { os: true } });
		expect(mocks.patchTenant).not.toHaveBeenCalled();
	});

	it("enables a workspace renamed to a name another tenant already holds", async () => {
		const context = userContext();
		context.env.DESCOPE_PROJECT_ID = "P3fictional";
		context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
		mocks.patchTenant
			.mockResolvedValueOnce(providerFailure("E073307"))
			.mockResolvedValueOnce({ ok: true });
		const { descopeTenantId } = await mocks.getOrganizationById();
		const client = await clientFor(context);
		await expect(
			client.completeOsOnboarding({
				organizationId: ORGANIZATION_ID,
				name: "Acme",
				slug: "personal-a1b2c3d4",
			}),
		).resolves.toMatchObject({ name: "Acme", features: { os: true } });
		expect(mocks.patchTenant.mock.calls).toEqual([
			[descopeTenantId, { name: "Acme" }],
			[descopeTenantId, { name: `Acme ${descopeTenantId.slice(-8)}` }],
		]);
	});

	it("holds a reserved organization until the creator has both roles in its own tenant", async () => {
		const context = userContext();
		context.env.DESCOPE_PROJECT_ID = "P3fictional";
		context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
		const tenantId = "org_self-reserved";
		mocks.getOrganizationById.mockResolvedValue({
			...(await mocks.getOrganizationById()),
			name: ONBOARDING.name,
			slug: ONBOARDING.slug,
			type: "organization",
			descopeTenantId: tenantId,
		});
		const profile = (localRoles: string[]) => ({
			ok: true,
			data: {
				userId: "user-1",
				userTenants: [
					{ tenantId: "org_other", roleNames: ["owner", "admin"] },
					{ tenantId, roleNames: localRoles },
				],
			},
		});
		mocks.loadDescopeUser.mockResolvedValueOnce(profile(["owner"]));
		mocks.loadDescopeUser.mockResolvedValueOnce(profile(["owner", "admin"]));
		const client = await clientFor(context);
		await expect(client.completeOsOnboarding(ONBOARDING)).rejects.toMatchObject(
			{ code: "SERVICE_UNAVAILABLE" },
		);
		expect(mocks.ensureOrganizationUnifiedGateway).not.toHaveBeenCalled();
		await expect(
			client.completeOsOnboarding(ONBOARDING),
		).resolves.toMatchObject({ features: { os: true } });
	});

	it.each(["T-legacy-random", "org_old-company"])(
		"upgrades another owned org repeatedly without changing legacy data (%s)",
		async (tenantId) => {
			const legacy = {
				id: ORGANIZATION_ID,
				createdAt: "2026-08-17T00:00:00.000Z",
				updatedAt: "2026-08-17T00:00:00.000Z",
				name: "Old Company",
				slug: "old-company",
				type: "organization",
				descopeTenantId: tenantId,
				features: { maxApps: 5, sso: true },
				metadata: null,
			};
			mocks.getOrganizationById.mockImplementation(async () => legacy);
			mocks.updateOrganization.mockImplementation(async (_db, _id, updates) =>
				Object.assign(legacy, updates),
			);
			mocks.getOrganizationAggregatorGateways.mockResolvedValue(
				new Map([[ORGANIZATION_ID, { slug: "legacy-gateway" }]]),
			);
			const client = await clientFor(
				userContext({
					organizationId: "11111111-1111-4111-8111-111111111111",
					tenantId: "org_other",
					userRole: "member",
					roles: ["member"],
					permissions: [],
				}),
			);
			const input = { ...ONBOARDING, name: legacy.name, slug: legacy.slug };
			for (let i = 0; i < 2; i++)
				await expect(client.completeOsOnboarding(input)).resolves.toMatchObject(
					{ features: { os: true } },
				);
			expect(mocks.getMemberByUserId).toHaveBeenCalledWith(
				expect.anything(),
				ORGANIZATION_ID,
				"user-1",
			);
			expect(mocks.updateOrganization).toHaveBeenLastCalledWith(
				expect.anything(),
				ORGANIZATION_ID,
				{
					name: legacy.name,
					slug: legacy.slug,
					features: { maxApps: 5, sso: true, os: true },
				},
			);
			expect(legacy.descopeTenantId).toBe(tenantId);
			expect(legacy.metadata).toBeNull();
			expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.anything(),
				expect.objectContaining({ gatewaySlug: "legacy-gateway" }),
			);
		},
	);

	it("logs a failed Work app install with its step and trace, keeping thrown text private", async () => {
		const context = userContext();
		const traceId = "0123456789abcdef0123456789abcdef";
		context.headers.set("traceparent", `00-${traceId}-0123456789abcdef-01`);
		const failure = new Error("private provider response", {
			cause: new TypeError("private request body"),
		});
		mocks.installDefaultWorkApps.mockRejectedValueOnce(failure);
		const complete = createRouterClient(completeOsOnboardingContract, {
			context,
		});
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(complete(ONBOARDING)).rejects.toBe(failure);
			expect(log).toHaveBeenCalledWith(
				"[Organizations] OS onboarding step failed",
				{
					event: "organization.os_onboarding_step_failed",
					step: "install_default_work_apps",
					traceId: "01234567-89ab-cdef-0123-456789abcdef",
					exception: { type: "Error", cause: { type: "TypeError" } },
				},
			);
		} finally {
			log.mockRestore();
		}
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
		expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
		await expect(complete(ONBOARDING)).resolves.toMatchObject({
			features: { os: true },
		});
	});

	it.each([
		["gateway", mocks.ensureOrganizationUnifiedGateway, "SERVICE_UNAVAILABLE"],
		["default tedi", mocks.autoProvisionFirstTedi, "SERVICE_UNAVAILABLE"],
	] as const)(
		"keeps the OS origin disabled until %s provisioning succeeds, then retries safely",
		async (step, mock, failure) => {
			mock.mockRejectedValueOnce(new Error(failure));
			const client = await clientFor();
			await expect(client.completeOsOnboarding(ONBOARDING)).rejects.toSatisfy(
				(error: { code?: string; message?: string }) =>
					error.code === failure || error.message === failure,
			);
			expect(mocks.updateOrganization).not.toHaveBeenCalled();
			expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
			if (step === "default tedi")
				expect(mocks.ensureOrganizationUnifiedGateway).not.toHaveBeenCalled();
			await expect(
				client.completeOsOnboarding(ONBOARDING),
			).resolves.toMatchObject({ features: { os: true } });
		},
	);

	it.each([
		["member", "active"],
		["admin", "active"],
		["owner", "suspended"],
	])(
		"rejects a caller without active ownership (%s, %s)",
		async (role, status) => {
			mocks.getMemberByUserId.mockResolvedValue({
				organizationId: ORGANIZATION_ID,
				descopeUserId: "user-1",
				role,
				status,
			});
			const client = await clientFor();
			await expect(
				client.completeOsOnboarding(ONBOARDING),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.updateOrganization).not.toHaveBeenCalled();
		},
	);

	it("never allows machine credentials to perform account onboarding", async () => {
		const client = await clientFor(apiKeyContext());
		await expect(client.completeOsOnboarding(ONBOARDING)).rejects.toMatchObject(
			{ code: "UNAUTHORIZED" },
		);
	});
});

describe("personal Descope tenant reconciliation", () => {
	const ALREADY_EXISTS = providerFailure(
		"E073307",
		"Failed to save tenant, tenant ID or Name already exists",
	);
	const DENIED = providerFailure("E-test", "permission denied");

	function managementClient(options?: {
		addTenant?: { ok: boolean; error?: Record<string, unknown> };
		addTenantRoles?: { ok: boolean; error?: Record<string, unknown> };
		loadTenant?: { ok: boolean };
		userTenants?: Array<{ tenantId: string; roleNames?: string[] }>;
	}) {
		return {
			management: {
				tenant: {
					createWithId: vi.fn().mockResolvedValue({ ok: true }),
					load: vi.fn().mockResolvedValue(options?.loadTenant ?? { ok: true }),
				},
				user: {
					addTenant: vi
						.fn()
						.mockResolvedValue(options?.addTenant ?? { ok: true }),
					addTenantRoles: vi
						.fn()
						.mockResolvedValue(options?.addTenantRoles ?? { ok: true }),
					loadByUserId: vi.fn().mockResolvedValue({
						ok: true,
						data: {
							loginIds: ["new-user@example.com"],
							userTenants: options?.userTenants ?? [],
						},
					}),
				},
			},
		};
	}

	async function reconcile(
		mgmt: ReturnType<typeof managementClient>,
		name = "New User's Workspace",
	) {
		const { __organizationsTest } = await import("./organizations");
		return __organizationsTest.ensurePersonalDescopeTenantMembership(
			mgmt as never,
			{
				fallbackLoginId: "fallback@example.com",
				name,
				tenantId: "personal_user-1",
				userId: "user-1",
			},
		);
	}

	it.each([
		["is not yet a member", []],
		["is a member missing an owner role", ["admin"]],
	])(
		"associates the user before assigning owner roles when the user %s",
		async (_case, roleNames) => {
			const mgmt = managementClient({
				userTenants: roleNames.length
					? [{ tenantId: "personal_user-1", roleNames }]
					: [],
			});
			await reconcile(mgmt);
			expect(mgmt.management.user.addTenant).toHaveBeenCalledWith(
				"new-user@example.com",
				"personal_user-1",
			);
			expect(mgmt.management.user.addTenantRoles).toHaveBeenCalledWith(
				"new-user@example.com",
				"personal_user-1",
				["owner", "admin"],
			);
			expect(
				mgmt.management.user.addTenant.mock.invocationCallOrder[0],
			).toBeLessThan(
				mgmt.management.user.addTenantRoles.mock.invocationCallOrder[0]!,
			);
		},
	);

	it("short-circuits without re-writing when already an owner of the existing tenant", async () => {
		const mgmt = managementClient({
			userTenants: [
				{ tenantId: "personal_user-1", roleNames: ["owner", "admin"] },
			],
		});
		await reconcile(mgmt);
		expect(mgmt.management.user.addTenant).not.toHaveBeenCalled();
		expect(mgmt.management.user.addTenantRoles).not.toHaveBeenCalled();
	});

	it("retries tenant creation with a tenant-unique name when the name collides", async () => {
		// Descope tenant names are unique per project, so the empty-profile
		// fallback name ("Personal Workspace") collides with the first user that
		// took it and reports E073307 — the same code as a duplicate tenant ID.
		const mgmt = managementClient({ loadTenant: { ok: false } });
		mgmt.management.tenant.createWithId
			.mockResolvedValueOnce(ALREADY_EXISTS)
			.mockResolvedValueOnce({ ok: true });
		await reconcile(mgmt, "Personal Workspace");
		expect(mgmt.management.tenant.createWithId).toHaveBeenNthCalledWith(
			2,
			"personal_user-1",
			"Personal Workspace l_user-1",
			[],
		);
		expect(mgmt.management.user.addTenant).toHaveBeenCalledWith(
			"new-user@example.com",
			"personal_user-1",
		);
	});

	it("treats a duplicate tenant ID as a concurrent create and continues", async () => {
		const mgmt = managementClient();
		mgmt.management.tenant.load
			.mockResolvedValueOnce({ ok: false })
			.mockResolvedValueOnce({ ok: true });
		mgmt.management.tenant.createWithId.mockResolvedValue(ALREADY_EXISTS);
		await reconcile(mgmt);
		expect(mgmt.management.tenant.createWithId).toHaveBeenCalledOnce();
		expect(mgmt.management.user.addTenantRoles).toHaveBeenCalledOnce();
	});

	it("accepts idempotent already-associated responses", async () => {
		const alreadyAssociated = providerFailure(
			"E023002",
			"Failed to add user to tenant, user already part of the tenant",
		);
		await expect(
			reconcile(
				managementClient({
					addTenant: alreadyAssociated,
					addTenantRoles: alreadyAssociated,
				}),
			),
		).resolves.toBeUndefined();
	});

	it("retries association while a newly created tenant propagates", async () => {
		vi.useFakeTimers();
		try {
			const mgmt = managementClient({ loadTenant: { ok: false } });
			mgmt.management.user.addTenant
				.mockResolvedValueOnce(
					providerFailure(
						"E112201",
						"Tenant does not belong to the specified project",
					),
				)
				.mockResolvedValueOnce({ ok: true });
			const reconciliation = reconcile(mgmt);
			await vi.advanceTimersByTimeAsync(250);
			await reconciliation;
			expect(mgmt.management.tenant.createWithId).toHaveBeenCalledOnce();
			expect(mgmt.management.user.addTenant).toHaveBeenCalledTimes(2);
			expect(mgmt.management.user.addTenantRoles).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails closed when Descope rejects tenant creation or membership", async () => {
		const creation = managementClient({ loadTenant: { ok: false } });
		creation.management.tenant.createWithId.mockResolvedValue(DENIED);
		await expect(reconcile(creation)).rejects.toThrow(
			/Failed to create Descope tenant/,
		);
		expect(creation.management.user.addTenant).not.toHaveBeenCalled();
		await expect(
			reconcile(managementClient({ addTenant: DENIED })),
		).rejects.toThrow(/Failed to associate personal Descope tenant/);
	});
});
