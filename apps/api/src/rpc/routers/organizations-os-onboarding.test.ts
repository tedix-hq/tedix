import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";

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
vi.mock("@tedix/auth/aih-client", async (load) => ({
	...(await load<typeof import("@tedix/auth/aih-client")>()),
	loadAllDescopeMcpServers: mocks.loadAllDescopeMcpServers,
}));
vi.mock("@tedix/auth/fga", async (load) => ({
	...(await load<typeof import("@tedix/auth/fga")>()),
	deleteAllAppRelations: vi.fn(),
}));

vi.mock("../../lib/tedi-provisioning", () => ({
	autoProvisionFirstTedi: mocks.autoProvisionFirstTedi,
}));

vi.mock("@tedix/db/queries/organization-members", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-members")
	>()),
	getMemberByUserId: mocks.getMemberByUserId,
	getOrganizationAggregatorGateways: mocks.getOrganizationAggregatorGateways,
}));

vi.mock("../../lib/organization-mcp-gateway", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../lib/organization-mcp-gateway")
	>()),
	ensureOrganizationUnifiedGateway: mocks.ensureOrganizationUnifiedGateway,
}));

vi.mock("@tedix/db/queries/organizations", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/organizations")>()),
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
			const { organizationsContractRouter } = await import("./organizations");
			const context = userContext();
			Object.assign(context, {
				organizationId: ORGANIZATION_ID,
				userRole: "owner",
			});
			context.env.DESCOPE_PROJECT_ID = "P3fictional";
			context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
			context.user!.permissions = ["settings:manage"];
			const client = createRouterClient(organizationsContractRouter, {
				context,
			});
			mocks.patchTenant.mockResolvedValueOnce({
				ok: false,
				error: { errorCode: "E_TEST" },
			});
			const input = {
				organizationId: ORGANIZATION_ID,
				name: "Example Studio",
				slug: "personal-a1b2c3d4",
			};
			await expect(client[operation](input)).rejects.toThrow("E_TEST");
			await expect(client[operation](input)).resolves.toMatchObject({
				name: "Example Studio",
			});
			expect(mocks.patchTenant).toHaveBeenCalledWith("personal_user-1", {
				name: "Example Studio",
			});
		},
	);
	it("retains an organization after tenant deletion fails, then retires it on retry", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const context = userContext();
		context.user!.roles = ["platform-admin"];
		context.env.DESCOPE_PROJECT_ID = "P3fictional";
		context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
		const client = createRouterClient(organizationsContractRouter, { context });
		mocks.deleteTenant.mockResolvedValueOnce({
			ok: false,
			error: { errorCode: "E_TEST" },
		});
		const input = { organizationId: ORGANIZATION_ID, force: true };
		await expect(client.delete(input)).rejects.toThrow("E_TEST");
		expect(mocks.retireOrganization).not.toHaveBeenCalled();
		await expect(client.delete(input)).resolves.toMatchObject({
			success: true,
		});
		expect(mocks.retireOrganization).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		"deletes every app and provider entry on forced retirement (already retired: %s)",
		async (alreadyRetired) => {
			const { organizationsContractRouter } = await import("./organizations");
			const context = userContext();
			context.user!.roles = ["platform-admin"];
			context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
			const org = await mocks.getOrganizationById();
			if (alreadyRetired) org.metadata = { retiredAt: "2026-01-01T00:00:00Z" };
			const apps = [
				{
					id: "app-one",
					metadata: { mcpConfig: { descopeResourceId: "MS-one" } },
				},
				{
					id: "app-two",
					metadata: JSON.stringify({
						mcpConfig: { descopeResourceId: "MS-two" },
					}),
				},
				{ id: "app-local", metadata: null },
			];
			mocks.getAppsByOrganization.mockImplementation(async () => [...apps]);
			mocks.deleteApp.mockImplementation(async (_db, id) => {
				apps.splice(
					apps.findIndex((app) => app.id === id),
					1,
				);
				return true;
			});
			const client = createRouterClient(organizationsContractRouter, {
				context,
			});
			const input = { organizationId: ORGANIZATION_ID, force: true };
			await expect(client.delete(input)).resolves.toEqual({ success: true });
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
			await expect(client.delete(input)).resolves.toEqual({ success: true });
			expect(mocks.deleteApp).toHaveBeenCalledTimes(3);
			expect(mocks.deleteMcpServerRegistration).toHaveBeenCalledTimes(2);
		},
	);

	it.each(["list", "provider", "row"])(
		"keeps retirement retryable after %s cleanup fails",
		async (failure) => {
			const { organizationsContractRouter } = await import("./organizations");
			const context = userContext();
			context.user!.roles = ["platform-admin"];
			context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
			mocks.getAppsByOrganization.mockResolvedValue([
				{
					id: "app-one",
					metadata: { mcpConfig: { descopeResourceId: "MS-one" } },
				},
			]);
			if (failure === "list")
				mocks.getAppsByOrganization.mockRejectedValueOnce(
					new Error("cleanup unavailable"),
				);
			if (failure === "provider")
				mocks.deleteMcpServerRegistration.mockRejectedValueOnce(
					new Error("cleanup unavailable"),
				);
			if (failure === "row") mocks.deleteApp.mockResolvedValueOnce(false);
			const client = createRouterClient(organizationsContractRouter, {
				context,
			});
			const input = { organizationId: ORGANIZATION_ID, force: true };
			await expect(client.delete(input)).rejects.toThrow();
			expect(mocks.retireOrganization).not.toHaveBeenCalled();
			expect(mocks.deleteTenant).not.toHaveBeenCalled();
			if (failure !== "row") expect(mocks.deleteApp).not.toHaveBeenCalled();
			await expect(client.delete(input)).resolves.toEqual({ success: true });
			expect(mocks.retireOrganization).toHaveBeenCalledOnce();
		},
	);

	it("retries a failed D1 deletion after the provider entry is already absent", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const context = userContext();
		context.user!.roles = ["platform-admin"];
		context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
		mocks.getAppsByOrganization.mockResolvedValue([
			{
				id: "app-one",
				metadata: { mcpConfig: { descopeResourceId: "MS-one" } },
			},
		]);
		mocks.deleteApp.mockRejectedValueOnce(new Error("D1 unavailable"));
		const client = createRouterClient(organizationsContractRouter, { context });
		const input = { organizationId: ORGANIZATION_ID, force: true };
		await expect(client.delete(input)).rejects.toThrow("D1 unavailable");
		mocks.deleteMcpServerRegistration.mockRejectedValue(
			new Error("resource absent"),
		);
		mocks.loadAllDescopeMcpServers.mockRejectedValueOnce(
			new Error("provider unavailable"),
		);
		await expect(client.delete(input)).rejects.toThrow("provider unavailable");
		expect(mocks.deleteApp).toHaveBeenCalledOnce();
		expect(mocks.retireOrganization).not.toHaveBeenCalled();
		mocks.loadAllDescopeMcpServers.mockResolvedValue([]);
		await expect(client.delete(input)).resolves.toEqual({ success: true });
		expect(mocks.deleteApp).toHaveBeenCalledTimes(2);
	});

	it("does not retire or delete the tenant until workspace cleanup succeeds", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const context = userContext();
		context.user!.roles = ["platform-admin"];
		context.env.DESCOPE_PROJECT_ID = "P3fictional";
		context.env.DESCOPE_MANAGEMENT_KEY = "fictional-key";
		const client = createRouterClient(organizationsContractRouter, { context });
		mocks.deleteOrganizationWorkspaceDocuments.mockRejectedValueOnce(
			new Error("workspace unavailable"),
		);
		const input = { organizationId: ORGANIZATION_ID, force: true };
		await expect(client.delete(input)).rejects.toThrow("workspace unavailable");
		expect(mocks.retireOrganization).not.toHaveBeenCalled();
		expect(mocks.deleteTenant).not.toHaveBeenCalled();
		await expect(client.delete(input)).resolves.toEqual({ success: true });
		expect(mocks.deleteOrganizationWorkspaceDocuments).toHaveBeenCalledTimes(2);
		expect(mocks.retireOrganization).toHaveBeenCalledOnce();
	});

	it("requires platform authority and exact confirmation before destructive storage cleanup", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const input = {
			organizationId: ORGANIZATION_ID,
			confirmOrganizationId: ORGANIZATION_ID,
		};
		for (const context of [userContext(), apiKeyContext()]) {
			const client = createRouterClient(organizationsContractRouter, {
				context,
			});
			await expect(client.purgeStorage(input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		const context = userContext();
		context.user!.roles = ["platform-admin"];
		const client = createRouterClient(organizationsContractRouter, { context });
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
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});

		await expect(
			client.completeOsOnboarding({
				organizationId: ORGANIZATION_ID,
				name: "Acme Studio",
				slug: "acme-studio",
			}),
		).resolves.toMatchObject({
			id: ORGANIZATION_ID,
			name: "Acme Studio",
			slug: "acme-studio",
			features: { maxApps: 1, sso: false, os: true },
		});

		expect(mocks.updateOrganization).toHaveBeenCalledWith(
			expect.anything(),
			ORGANIZATION_ID,
			expect.objectContaining({
				name: "Acme Studio",
				slug: "acme-studio",
				features: { maxApps: 1, sso: false, os: true },
			}),
		);
		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			{
				organizationId: ORGANIZATION_ID,
				organizationName: "Acme Studio",
				organizationSlug: "acme-studio",
				gatewaySlug: undefined,
			},
		);
		expect(mocks.autoProvisionFirstTedi).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			ORGANIZATION_ID,
			undefined,
			"user-1",
		);
		expect(mocks.installDefaultWorkApps).toHaveBeenCalledWith(
			expect.anything(),
			ORGANIZATION_ID,
			{ kind: "user", id: "user-1" },
		);
		expect(
			mocks.installDefaultWorkApps.mock.invocationCallOrder[0],
		).toBeLessThan(mocks.updateOrganization.mock.invocationCallOrder[0]!);
		expect(
			mocks.autoProvisionFirstTedi.mock.invocationCallOrder[0],
		).toBeLessThan(
			mocks.ensureOrganizationUnifiedGateway.mock.invocationCallOrder[0] ?? 0,
		);
		expect(mocks.emitAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				action: "organization.os_onboarding_completed",
				organizationId: ORGANIZATION_ID,
			}),
		);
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
			const { organizationsContractRouter } = await import("./organizations");
			const client = createRouterClient(organizationsContractRouter, {
				context: userContext({
					organizationId: "11111111-1111-4111-8111-111111111111",
					tenantId: "org_other",
					userRole: "member",
					roles: ["member"],
					permissions: [],
				}),
			});
			const input = {
				organizationId: ORGANIZATION_ID,
				name: legacy.name,
				slug: legacy.slug,
			};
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

	it("keeps the OS origin disabled until Work apps are installed and retries safely", async () => {
		mocks.installDefaultWorkApps.mockRejectedValueOnce(
			new Error("installation unavailable"),
		);
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});
		const input = {
			organizationId: ORGANIZATION_ID,
			name: "Pine Studio",
			slug: "pine-studio",
		};
		await expect(client.completeOsOnboarding(input)).rejects.toThrow(
			"installation unavailable",
		);
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
		await expect(client.completeOsOnboarding(input)).resolves.toMatchObject({
			features: { os: true },
		});
	});

	it("keeps the OS origin disabled until gateway provisioning succeeds", async () => {
		mocks.ensureOrganizationUnifiedGateway.mockRejectedValue(
			new Error("Descope unavailable"),
		);
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});

		await expect(
			client.completeOsOnboarding({
				organizationId: ORGANIZATION_ID,
				name: "Acme",
				slug: "acme",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
		expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
	});

	it("keeps the OS origin disabled until default tedi provisioning succeeds", async () => {
		mocks.autoProvisionFirstTedi.mockRejectedValue(
			new Error("identity unavailable"),
		);
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});

		await expect(
			client.completeOsOnboarding({
				organizationId: ORGANIZATION_ID,
				name: "Acme",
				slug: "acme",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		expect(mocks.ensureOrganizationUnifiedGateway).not.toHaveBeenCalled();
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
	});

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
			const { organizationsContractRouter } = await import("./organizations");
			const client = createRouterClient(organizationsContractRouter, {
				context: userContext(),
			});

			await expect(
				client.completeOsOnboarding({
					organizationId: ORGANIZATION_ID,
					name: "Acme",
					slug: "acme",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.updateOrganization).not.toHaveBeenCalled();
		},
	);

	it("never allows machine credentials to perform account onboarding", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: apiKeyContext(),
		});

		await expect(
			client.completeOsOnboarding({
				organizationId: ORGANIZATION_ID,
				name: "Acme",
				slug: "acme",
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});

describe("personal Descope tenant reconciliation", () => {
	function managementClient(options?: {
		addTenant?: { ok: boolean; error?: Record<string, string> };
		addTenantRoles?: { ok: boolean; error?: Record<string, string> };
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

	it("associates the user before assigning owner roles", async () => {
		const { __organizationsTest } = await import("./organizations");
		const mgmt = managementClient();

		await __organizationsTest.ensurePersonalDescopeTenantMembership(
			mgmt as never,
			{
				fallbackLoginId: "fallback@example.com",
				name: "New User's Workspace",
				tenantId: "personal_user-1",
				userId: "user-1",
			},
		);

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
	});

	it("short-circuits without re-writing when already an owner of the existing tenant", async () => {
		const { __organizationsTest } = await import("./organizations");
		// Existing tenant (load ok, not created by this request) and the user is
		// already a member carrying the owner roles — the redundant addTenant /
		// addTenantRoles that fired on every getMyOrganization call must be skipped.
		const mgmt = managementClient({
			loadTenant: { ok: true },
			userTenants: [
				{ tenantId: "personal_user-1", roleNames: ["owner", "admin"] },
			],
		});

		await __organizationsTest.ensurePersonalDescopeTenantMembership(
			mgmt as never,
			{
				fallbackLoginId: "fallback@example.com",
				name: "New User's Workspace",
				tenantId: "personal_user-1",
				userId: "user-1",
			},
		);

		expect(mgmt.management.user.addTenant).not.toHaveBeenCalled();
		expect(mgmt.management.user.addTenantRoles).not.toHaveBeenCalled();
	});

	it("still provisions when the user is a member but missing an owner role", async () => {
		const { __organizationsTest } = await import("./organizations");
		const mgmt = managementClient({
			loadTenant: { ok: true },
			userTenants: [{ tenantId: "personal_user-1", roleNames: ["admin"] }],
		});

		await __organizationsTest.ensurePersonalDescopeTenantMembership(
			mgmt as never,
			{
				fallbackLoginId: "fallback@example.com",
				name: "New User's Workspace",
				tenantId: "personal_user-1",
				userId: "user-1",
			},
		);

		expect(mgmt.management.user.addTenantRoles).toHaveBeenCalledWith(
			"new-user@example.com",
			"personal_user-1",
			["owner", "admin"],
		);
	});

	it("retries tenant creation with a user-unique name when the name collides", async () => {
		// Descope tenant names are unique per project, so the empty-profile
		// fallback name ("Personal Workspace") collides with the first user that
		// took it and reports E073307 — the same code as a duplicate tenant ID.
		const mgmt = managementClient({ loadTenant: { ok: false } });
		mgmt.management.tenant.createWithId
			.mockResolvedValueOnce({
				ok: false,
				error: {
					errorCode: "E073307",
					errorDescription:
						"Failed to save tenant, tenant ID or Name already exists",
				},
			})
			.mockResolvedValueOnce({ ok: true });
		const { __organizationsTest } = await import("./organizations");

		await __organizationsTest.ensurePersonalDescopeTenantMembership(
			mgmt as never,
			{
				fallbackLoginId: "fallback@example.com",
				name: "Personal Workspace",
				tenantId: "personal_user-1",
				userId: "user-1",
			},
		);

		expect(mgmt.management.tenant.createWithId).toHaveBeenNthCalledWith(
			2,
			"personal_user-1",
			"Personal Workspace user-1",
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
		mgmt.management.tenant.createWithId.mockResolvedValue({
			ok: false,
			error: {
				errorCode: "E073307",
				errorDescription:
					"Failed to save tenant, tenant ID or Name already exists",
			},
		});
		const { __organizationsTest } = await import("./organizations");

		await __organizationsTest.ensurePersonalDescopeTenantMembership(
			mgmt as never,
			{
				fallbackLoginId: "fallback@example.com",
				name: "New User's Workspace",
				tenantId: "personal_user-1",
				userId: "user-1",
			},
		);

		expect(mgmt.management.tenant.createWithId).toHaveBeenCalledOnce();
		expect(mgmt.management.user.addTenantRoles).toHaveBeenCalledOnce();
	});

	it("fails closed when tenant creation is rejected for another reason", async () => {
		const mgmt = managementClient({ loadTenant: { ok: false } });
		mgmt.management.tenant.createWithId.mockResolvedValue({
			ok: false,
			error: { errorCode: "E-test", errorDescription: "permission denied" },
		});
		const { __organizationsTest } = await import("./organizations");

		await expect(
			__organizationsTest.ensurePersonalDescopeTenantMembership(mgmt as never, {
				fallbackLoginId: "fallback@example.com",
				name: "New User's Workspace",
				tenantId: "personal_user-1",
				userId: "user-1",
			}),
		).rejects.toThrow(/Failed to create personal Descope tenant/);
		expect(mgmt.management.user.addTenant).not.toHaveBeenCalled();
	});

	it("accepts idempotent already-associated responses", async () => {
		const { __organizationsTest } = await import("./organizations");
		const alreadyAssociated = {
			ok: false,
			error: {
				errorCode: "E023002",
				errorDescription:
					"Failed to add user to tenant, user already part of the tenant",
			},
		};

		await expect(
			__organizationsTest.ensurePersonalDescopeTenantMembership(
				managementClient({
					addTenant: alreadyAssociated,
					addTenantRoles: alreadyAssociated,
				}) as never,
				{
					fallbackLoginId: "fallback@example.com",
					name: "New User's Workspace",
					tenantId: "personal_user-1",
					userId: "user-1",
				},
			),
		).resolves.toBeUndefined();
	});

	it("retries association while a newly created tenant propagates", async () => {
		vi.useFakeTimers();
		try {
			const mgmt = managementClient({ loadTenant: { ok: false } });
			mgmt.management.user.addTenant
				.mockResolvedValueOnce({
					ok: false,
					error: {
						errorCode: "E112201",
						errorDescription: "Tenant does not belong to the specified project",
					},
				})
				.mockResolvedValueOnce({ ok: true });
			const { __organizationsTest } = await import("./organizations");

			const reconciliation =
				__organizationsTest.ensurePersonalDescopeTenantMembership(
					mgmt as never,
					{
						fallbackLoginId: "fallback@example.com",
						name: "New User's Workspace",
						tenantId: "personal_user-1",
						userId: "user-1",
					},
				);
			await vi.advanceTimersByTimeAsync(250);
			await reconciliation;

			expect(mgmt.management.tenant.createWithId).toHaveBeenCalledOnce();
			expect(mgmt.management.user.addTenant).toHaveBeenCalledTimes(2);
			expect(mgmt.management.user.addTenantRoles).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails closed when Descope rejects the membership", async () => {
		const { __organizationsTest } = await import("./organizations");

		await expect(
			__organizationsTest.ensurePersonalDescopeTenantMembership(
				managementClient({
					addTenant: {
						ok: false,
						error: {
							errorCode: "E-test",
							errorDescription: "permission denied",
						},
					},
				}) as never,
				{
					fallbackLoginId: "fallback@example.com",
					name: "New User's Workspace",
					tenantId: "personal_user-1",
					userId: "user-1",
				},
			),
		).rejects.toThrow(/Failed to associate personal Descope tenant/);
	});
});
