import {
	StageHumanMcpConsentInputSchema,
	VerifyHumanMcpGrantInputSchema,
	VerifyHumanMcpGrantResultSchema,
} from "@tedix/api-contract/schemas/mcp-grant";
import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import {
	collectDescopeResourceScopes,
	toDescopeConnectionScopes,
} from "@tedix/api-contract/utils/mcp-scope-catalog";
import { isReadConsentScope } from "@tedix/mcp-shared/auth/consent-scopes";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	setAttribute: vi.fn(),
	verificationReads: vi.fn(),
	getOrganizationByDescopeId: vi.fn(),
	getMemberByUserId: vi.fn(),
	getOrganizationAggregatorGateways: vi.fn(),
	loadByUserId: vi.fn(),
	searchConsents: vi.fn(),
	deleteConsents: vi.fn(),
	searchDescopeMcpServerClients: vi.fn(),
	loadDescopeMcpServer: vi.fn(),
	allowDescopeClientPartialScopes: vi.fn(async () => undefined),
	listMcpConsentSelections: vi.fn(),
	listMcpConsentGrants: vi.fn(),
	listAnalyticsAuditActivityWindow: vi.fn(),
	disableMcpConsentSelection: vi.fn(),
	getMcpConsentSelection: vi.fn(),
	getMcpConsentGrant: vi.fn(),
	getMcpConsentPending: vi.fn(),
	stageMcpConsentPending: vi.fn(),
	promoteMcpConsentPending: vi.fn(),
	replaceMcpConsentSelection: vi.fn(),
	isMcpConsentAppInUse: vi.fn(),
	getMcpConsentResource: vi.fn(),
	recordMcpInboundClientAttempt: vi.fn(async () => undefined),
	managementClientOptions: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
	tracing: {
		enterSpan: async (
			_name: string,
			callback: (span: {
				setAttribute: typeof mocks.setAttribute;
			}) => Promise<unknown>,
		) => callback({ setAttribute: mocks.setAttribute }),
	},
}));

vi.mock("@tedix/db/queries/analytics-audit", () => ({
	listAnalyticsAuditActivityWindow: mocks.listAnalyticsAuditActivityWindow,
}));

vi.mock("@tedix/db/queries/mcp-consent", () => ({
	listMcpConsentSelections: mocks.listMcpConsentSelections,
	listMcpConsentGrants: mocks.listMcpConsentGrants,
	disableMcpConsentSelection: mocks.disableMcpConsentSelection,
	getMcpConsentSelection: mocks.getMcpConsentSelection,
	getMcpConsentGrant: mocks.getMcpConsentGrant,
	getMcpConsentPending: mocks.getMcpConsentPending,
	getMcpConsentVerificationState: async (
		db: unknown,
		key: {
			mcpServerId: string;
			descopeUserId: string;
			selectedTenantIds: string[];
			targetOrganization?: string;
		},
	) => {
		const resource = await mocks.getMcpConsentResource(db, {
			mcpServerId: key.mcpServerId,
		});
		if (!resource) return null;
		const members = await import("@tedix/db/queries/organization-members");
		mocks.verificationReads(key.targetOrganization);
		const memberships = await members.getMembershipsByDescopeTenants(
			db as never,
			key.targetOrganization === undefined
				? key.selectedTenantIds
				: key.selectedTenantIds.filter((id) => id === key.targetOrganization),
			key.descopeUserId,
		);
		return {
			resource,
			current: await mocks.getMcpConsentGrant(db, key),
			pending: await mocks.getMcpConsentPending(db, key),
			memberships,
			gateways: await mocks.getOrganizationAggregatorGateways(
				db,
				memberships.map((row) => row.organizationId),
			),
			touchDue: false,
		};
	},
	finalizeMcpConsentGrant: (db: unknown, key: unknown) =>
		mocks.getMcpConsentGrant(db, key),
	stageMcpConsentPending: mocks.stageMcpConsentPending,
	promoteMcpConsentPending: mocks.promoteMcpConsentPending,
	replaceMcpConsentSelection: mocks.replaceMcpConsentSelection,
	isMcpConsentAppInUse: mocks.isMcpConsentAppInUse,
	getMcpConsentResource: mocks.getMcpConsentResource,
	recordMcpInboundClientAttempt: mocks.recordMcpInboundClientAttempt,
}));

vi.mock("@tedix/auth/aih-client", () => ({
	searchDescopeMcpServerClients: mocks.searchDescopeMcpServerClients,
	loadDescopeMcpServer: mocks.loadDescopeMcpServer,
	allowDescopeClientPartialScopes: mocks.allowDescopeClientPartialScopes,
}));

vi.mock("@tedix/db/queries/organizations", async (importOriginal) => ({
	isOrganizationOffboarding: (
		await importOriginal<typeof import("@tedix/db/queries/organizations")>()
	).isOrganizationOffboarding,
	getOrganizationByDescopeId: mocks.getOrganizationByDescopeId,
}));
vi.mock("@tedix/db/queries/organization-members", () => ({
	getMemberByUserId: mocks.getMemberByUserId,
	// The batched production query, expressed through the per-row mocks so
	// every organization and member case covers both lookups.
	getMembershipsByDescopeTenants: async (
		db: unknown,
		tenantIds: string[],
		userId: string,
	) => {
		const rows = [];
		for (const descopeTenantId of tenantIds) {
			const organization = await mocks.getOrganizationByDescopeId(
				db,
				descopeTenantId,
			);
			if (!organization) continue;
			const member = await mocks.getMemberByUserId(db, organization.id, userId);
			if (member)
				rows.push({
					organizationId: organization.id,
					descopeTenantId,
					status: member.status,
					inboundClientPolicyJson:
						organization.metadata?.mcpInboundClientPolicy === undefined
							? null
							: JSON.stringify(organization.metadata.mcpInboundClientPolicy),
				});
		}
		return rows;
	},
	getOrganizationAggregatorGateways: mocks.getOrganizationAggregatorGateways,
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: (_env: unknown, options?: unknown) => (
		mocks.managementClientOptions(options),
		{
			management: {
				user: { loadByUserId: mocks.loadByUserId },
				inboundApplication: {
					searchConsents: mocks.searchConsents,
					deleteConsents: mocks.deleteConsents,
				},
			},
		}
	),
}));

// Cases change provider answers between calls; each starts with no kept facts.
beforeEach(async () => {
	(await import("./mcp-grant")).forgetHumanMcpProviderFacts();
});

const orgIds = [
	"00000000-0000-4000-8000-000000000001",
	"00000000-0000-4000-8000-000000000002",
];
const tenantIds = ["tenant-1", "tenant-2"];
const input = {
	descopeUserId: "user-1",
	resourceUrl: "https://connect.mcp.tedix.dev/mcp",
	selectedTenantIds: tenantIds,
	mcpServerId: "server-1",
	clientId: "client-1",
	consentId: "consent-1",
	consentRevision: "00000000-0000-4000-8000-000000000001",
	tokenScopes: ["mcp:apps.read"],
};
const env = {
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "key",
} as CloudflareEnv;

/**
 * Default grant read for single-install cases: the latest selection row is the
 * only grant, as for a row written before multiple grants existed.
 */
function useLatestSelectionAsOnlyGrant() {
	mocks.getMcpConsentGrant.mockImplementation(
		async (db: unknown, key: { revision: string }) => {
			const row = await mocks.getMcpConsentSelection(db, key);
			return row?.status === "active" && row.revision === key.revision
				? row
				: null;
		},
	);
}

describe("verifyHumanMcpGrant", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		useLatestSelectionAsOnlyGrant();
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: input.mcpServerId,
			type: "mcp",
			audienceWhitelist: [input.resourceUrl],
			approvedScopes: {
				permissionsScopes: [],
				connectionsScopes: [
					{ name: "mcp:apps.read" },
					{ name: "mcp:work.read" },
				],
			},
		});
		mocks.deleteConsents.mockResolvedValue({ ok: true });
		mocks.getMcpConsentPending.mockResolvedValue(null);
		mocks.getOrganizationByDescopeId.mockImplementation(
			async (_db: unknown, tenantId: string) => ({
				id: orgIds[tenantIds.indexOf(tenantId)],
				descopeTenantId: tenantId,
			}),
		);
		mocks.getMemberByUserId.mockResolvedValue({ status: "active" });
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([
				[orgIds[0], { slug: "org-one-unified" }],
				[orgIds[1], { slug: "org-two-unified" }],
			]),
		);
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { userTenants: tenantIds.map((tenantId) => ({ tenantId })) },
		});
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "app-1",
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				status: "verified",
			},
		]);
		mocks.getMcpConsentResource.mockResolvedValue({
			appId: "connect-app",
			organizationId: orgIds[0],
			slug: "connect",
			metadata: {
				mcpConfig: {
					multiOrgConsent: true,
					descopeResourceId: input.mcpServerId,
					protectedResourceMetadata: {
						scopes_supported: ["mcp:apps.read", "mcp:work.read"],
					},
				},
			},
		});
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes: input.tokenScopes,
				},
			],
		});
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "active",
			selectedTenantIds: tenantIds,
			approvedScopes: input.tokenScopes,
		});
	});

	it("reads the resource catalog independently of the request and only this client's active grants", async () => {
		const { getHumanMcpConsentOptions } = await import("./mcp-grant");
		mocks.listMcpConsentGrants.mockResolvedValue([
			{
				appId: "app-1",
				selectedTenantIds: tenantIds,
				approvedScopes: ["mcp:work.read"],
			},
			{
				appId: "other-app",
				selectedTenantIds: tenantIds,
				approvedScopes: ["mcp:apps.write"],
			},
			{
				appId: "app-1",
				selectedTenantIds: ["other-tenant"],
				approvedScopes: ["mcp:apps.write"],
			},
		]);
		expect(
			await getHumanMcpConsentOptions(
				{} as never,
				env,
				input.descopeUserId,
				input,
			),
		).toEqual({
			supportedScopes: ["mcp:apps.read", "mcp:work.read"],
			existingScopes: ["mcp:apps.read", "mcp:work.read"],
			selectedTenantIds: tenantIds,
		});
		expect(mocks.listMcpConsentGrants).toHaveBeenCalledWith(
			{},
			{
				descopeUserId: input.descopeUserId,
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
			},
		);
		mocks.getMcpConsentSelection.mockResolvedValue({
			status: "revoked",
			appId: "app-1",
		});
		expect(
			await getHumanMcpConsentOptions(
				{} as never,
				env,
				input.descopeUserId,
				input,
			),
		).toMatchObject({
			existingScopes: [],
			selectedTenantIds: [],
			selectionRevoked: true,
		});
		mocks.searchDescopeMcpServerClients.mockResolvedValue([]);
		expect(
			await getHumanMcpConsentOptions(
				{} as never,
				env,
				input.descopeUserId,
				input,
			),
		).toBeNull();
	});

	it("verifies a Minimal profile/email grant without granting operational scopes", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: input.mcpServerId,
			type: "mcp",
			audienceWhitelist: [input.resourceUrl],
			approvedScopes: {
				permissionsScopes: [],
				connectionsScopes: [{ name: "profile" }, { name: "email" }],
			},
		});
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "active",
			selectedTenantIds: tenantIds,
			approvedScopes: ["profile", "email"],
		});
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes: ["openid", "profile", "email", "offline_access"],
				},
			],
		});
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["profile", "email"],
				supportsConsentScopeCeiling: true,
			}),
		).toMatchObject({ allowed: true, effectiveScopes: ["profile", "email"] });
	});

	it("judges only the explicit target's membership, and reads the whole selection when the target matches nothing", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const timing = vi.spyOn(console, "log").mockImplementation(() => {});
		onTestFinished(() => timing.mockRestore());
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				targetOrganization: tenantIds[1],
			}),
		).toMatchObject({
			allowed: true,
			organizations: [{ organizationId: orgIds[1] }],
		});
		expect(mocks.verificationReads.mock.calls).toEqual([[tenantIds[1]]]);
		// The other organization's membership is not consulted, but the target's
		// own live membership still decides.
		mocks.getMemberByUserId.mockResolvedValue({ status: "suspended" });
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				targetOrganization: tenantIds[1],
			}),
		).toMatchObject({ allowed: false, reason: "membership_missing" });
		mocks.verificationReads.mockClear();
		mocks.getMemberByUserId.mockResolvedValue({ status: "active" });
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				targetOrganization: "unknown",
			}),
		).toMatchObject({
			allowed: true,
			organizations: [
				{ organizationId: orgIds[0] },
				{ organizationId: orgIds[1] },
			],
		});
		expect(mocks.verificationReads.mock.calls).toEqual([
			["unknown"],
			[undefined],
		]);
		const receipts = timing.mock.calls
			.map(([line]) => JSON.parse(line))
			.filter((row) => row._tr === "mcp_grant_timing");
		expect(receipts).toMatchObject([
			{
				organizations: 2,
				explicit_target: true,
				snapshot_reads: 1,
				memberships_loaded: 1,
				broad_fallback: false,
			},
			{ snapshot_reads: 1, memberships_loaded: 1, broad_fallback: false },
			{
				organizations: 2,
				explicit_target: true,
				snapshot_reads: 2,
				memberships_loaded: 2,
				broad_fallback: true,
			},
		]);
	});

	it("keeps the same grant usable after deleting one organization's gateway", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const expected = orgIds.map((organizationId, index) => ({
			organizationId,
			descopeTenantId: tenantIds[index],
			gatewaySlug: index === 0 ? "org-one-unified" : "org-two-unified",
		}));
		expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
			allowed: true,
			reason: "active",
			allowedTools: null,
			organizations: expected,
		});
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([[orgIds[1], { slug: "org-two-unified" }]]),
		);
		expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
			allowed: true,
			reason: "active",
			allowedTools: null,
			organizations: [expected[1]],
		});
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
		expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
			allowed: false,
			reason: "membership_missing",
			organizations: [],
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
	});

	it.each(["active", "pending"])(
		"keeps usable organizations when a gateway disappears from an %s grant",
		async (state) => {
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			const grant = await mocks.getMcpConsentSelection();
			if (state === "pending") {
				mocks.getMcpConsentSelection.mockResolvedValue(null);
				mocks.getMcpConsentPending.mockResolvedValue({
					...grant,
					expectedActiveRevision: null,
					expiresAt: "2999-01-01T00:00:00.000Z",
				});
				mocks.promoteMcpConsentPending.mockImplementation(async () => {
					mocks.getMcpConsentSelection.mockResolvedValue(grant);
				});
			}
			mocks.getOrganizationAggregatorGateways.mockResolvedValue(
				new Map([[orgIds[0], { slug: "org-one-unified" }]]),
			);
			expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
				allowed: true,
				reason: "active",
				allowedTools: null,
				organizations: [
					{
						organizationId: orgIds[0],
						descopeTenantId: tenantIds[0],
						gatewaySlug: "org-one-unified",
					},
				],
			});
			if (state === "pending") {
				expect(mocks.promoteMcpConsentPending).toHaveBeenCalledWith(
					expect.anything(),
					expect.objectContaining({ selectedTenantIds: tenantIds }),
				);
			}
			expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		},
	);

	it.each([undefined, { slug: "" }])(
		"does not stage a multi-org selection with an unusable gateway %j",
		async (gateway) => {
			const { stageHumanMcpConsent } = await import("./mcp-grant");
			const gateways = new Map([[orgIds[0], { slug: "org-one-unified" }]]);
			if (gateway) gateways.set(orgIds[1]!, gateway);
			mocks.getOrganizationAggregatorGateways.mockResolvedValue(gateways);
			expect(
				await stageHumanMcpConsent({} as never, env, input.descopeUserId, {
					clientId: input.clientId,
					resourceUrl: input.resourceUrl,
					selectedTenantIds: tenantIds,
					approvedScopes: input.tokenScopes,
				}),
			).toBeNull();
			expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
			expect(mocks.allowDescopeClientPartialScopes).not.toHaveBeenCalled();
		},
	);

	it("caps a widened refresh JWT at its installation's approved scopes", async () => {
		const issued = [
			...Object.keys(MCP_GRANULAR_CAPABILITY_SCOPES),
			"connections.read",
			"connections.execute",
			"connections.admin",
			"platform:admin",
		];
		const approved = issued.filter(
			(scope) => !scope.endsWith(".admin") && scope !== "platform:admin",
		);
		const clientId = "https://assistant.example/oauth-client.json";
		const clients = await mocks.searchDescopeMcpServerClients();
		mocks.searchDescopeMcpServerClients.mockResolvedValue(
			clients.map((client: Record<string, unknown>) => ({
				...client,
				clientId,
			})),
		);
		const server = await mocks.loadDescopeMcpServer();
		mocks.loadDescopeMcpServer.mockResolvedValue({
			...server,
			approvedScopes: {
				connectionsScopes: issued.map((name) => ({ name })),
			},
		});
		const resource = await mocks.getMcpConsentResource();
		resource.metadata.mcpConfig.protectedResourceMetadata.scopes_supported =
			issued;
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "active",
			selectedTenantIds: tenantIds,
			approvedScopes: approved,
		});
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes: approved,
				},
			],
		});
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const request = {
			...input,
			clientId,
			tokenScopes: issued,
			supportsConsentScopeCeiling: true as const,
		};
		const result = await verifyHumanMcpGrant({} as never, env, request);
		expect(VerifyHumanMcpGrantResultSchema.parse(result)).toMatchObject({
			allowed: true,
			effectiveScopes: approved,
			allowedTools: null,
		});
		await verifyHumanMcpGrant({} as never, env, request);
		// Unapproved admin claims do not force the platform-admin provider path.
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("keeps a narrowed token narrower and returns the exact saved tool selection", async () => {
		const approved = ["mcp:apps.read", "mcp:work.read"];
		const selectedTools = ["list_apps", "list_work_items"];
		const selection = await mocks.getMcpConsentSelection();
		mocks.getMcpConsentSelection.mockResolvedValue({
			...selection,
			approvedScopes: approved,
			selectedTools,
		});
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect(
			VerifyHumanMcpGrantResultSchema.parse(
				await verifyHumanMcpGrant({} as never, env, {
					...input,
					supportsConsentScopeCeiling: true,
				}),
			),
		).toMatchObject({
			allowed: true,
			effectiveScopes: input.tokenScopes,
			allowedTools: selectedTools,
		});
	});

	it("keeps exact scope matching for an edge that cannot enforce the ceiling", async () => {
		const scopes = ["mcp:apps.read", "mcp:work.read"];
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes,
				},
			],
		});
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: scopes,
			}),
		).toMatchObject({ allowed: false, reason: "selection_mismatch" });
	});

	describe("pending consent scope ceilings", () => {
		const issued = [
			...Object.keys(MCP_GRANULAR_CAPABILITY_SCOPES),
			"connections.read",
			"connections.execute",
			"connections.admin",
			"platform:admin",
		];
		const approved = issued.filter(
			(scope) => !scope.endsWith(".admin") && scope !== "platform:admin",
		);
		const request = {
			...input,
			clientId: "https://assistant.example/oauth-client.json",
			tokenScopes: issued,
			supportsConsentScopeCeiling: true as const,
		};
		function stage(scopes: string[] = approved) {
			const candidate = {
				appId: "app-1",
				revision: input.consentRevision,
				expectedActiveRevision: "old",
				selectedTenantIds: [...tenantIds],
				approvedScopes: [...scopes],
				expiresAt: "2999-01-01T00:00:00.000Z",
			};
			mocks.searchDescopeMcpServerClients.mockResolvedValue([
				{
					id: "app-1",
					mcpServerId: input.mcpServerId,
					clientId: request.clientId,
					status: "verified",
				},
			]);
			mocks.getMcpConsentGrant.mockResolvedValue(null);
			mocks.getMcpConsentPending.mockResolvedValue(candidate);
			mocks.promoteMcpConsentPending.mockImplementation(
				async (_db, promoted) => {
					mocks.getMcpConsentGrant.mockResolvedValue({ ...promoted });
					return true;
				},
			);
			mocks.loadDescopeMcpServer.mockResolvedValue({
				id: input.mcpServerId,
				type: "mcp",
				audienceWhitelist: [input.resourceUrl],
				approvedScopes: { connectionsScopes: issued.map((name) => ({ name })) },
			});
			mocks.searchConsents.mockResolvedValue({
				ok: true,
				data: [
					{
						id: input.consentId,
						appId: "app-1",
						userId: input.descopeUserId,
						scopes,
					},
				],
			});
			return candidate;
		}

		it("activates approval from a broader JWT without granting admin", async () => {
			stage();
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, request),
			).toMatchObject({ allowed: true, effectiveScopes: approved });
			expect(mocks.promoteMcpConsentPending).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					revision: input.consentRevision,
					expectedActiveRevision: "old",
					approvedScopes: approved,
					selectedTenantIds: tenantIds,
				}),
			);
			expect(
				await verifyHumanMcpGrant({} as never, env, request),
			).toMatchObject({ allowed: true, effectiveScopes: approved });
			expect(mocks.promoteMcpConsentPending).toHaveBeenCalledTimes(1);
			expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
		});

		it("preserves the full approval while a narrowed first token stays narrow", async () => {
			stage(["mcp:apps.read", "mcp:work.read"]);
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, {
					...request,
					tokenScopes: input.tokenScopes,
				}),
			).toMatchObject({ allowed: true, effectiveScopes: input.tokenScopes });
			expect(mocks.promoteMcpConsentPending).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					approvedScopes: ["mcp:apps.read", "mcp:work.read"],
				}),
			);
		});

		it("denies a first token with no approved scope overlap", async () => {
			stage(["mcp:work.read"]);
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, {
					...request,
					tokenScopes: input.tokenScopes,
				}),
			).toMatchObject({ allowed: false, reason: "scope_missing" });
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
			expect(mocks.searchConsents).not.toHaveBeenCalled();
		});

		it("keeps old callers strict when the issuer widens the first token", async () => {
			stage();
			mocks.searchConsents.mockResolvedValue({
				ok: true,
				data: [
					{
						id: input.consentId,
						appId: "app-1",
						userId: input.descopeUserId,
						scopes: issued,
					},
				],
			});
			mocks.loadByUserId.mockResolvedValue({
				ok: true,
				data: {
					roleNames: ["platform-admin"],
					userTenants: tenantIds.map((tenantId) => ({ tenantId })),
				},
			});
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			const { supportsConsentScopeCeiling: _support, ...oldRequest } = request;
			expect(
				await verifyHumanMcpGrant({} as never, env, oldRequest),
			).toMatchObject({ allowed: false, reason: "selection_mismatch" });
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});

		it.each([
			"revision",
			"organizations",
			"app",
			"expired",
			"membership",
			"consent",
			"cas",
			"revoke",
			"final_scopes",
			"final_revision",
			"final_organizations",
			"final_app",
		])("retains the %s fence for a widened first token", async (failure) => {
			const candidate = stage();
			if (failure === "revision") candidate.revision = "other-revision";
			if (failure === "organizations")
				candidate.selectedTenantIds = [tenantIds[0]!];
			if (failure === "app") candidate.appId = "other-app";
			if (failure === "expired")
				candidate.expiresAt = "2000-01-01T00:00:00.000Z";
			if (failure === "membership")
				mocks.getMemberByUserId.mockResolvedValue({ status: "inactive" });
			if (failure === "consent")
				mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
			if (failure === "cas")
				mocks.promoteMcpConsentPending.mockResolvedValue(false);
			if (failure === "revoke")
				mocks.promoteMcpConsentPending.mockImplementation(async () => {
					mocks.getMcpConsentGrant.mockResolvedValue(null);
					return true;
				});
			if (failure.startsWith("final_"))
				mocks.promoteMcpConsentPending.mockImplementation(
					async (_db, promoted) => {
						mocks.getMcpConsentGrant.mockResolvedValue({
							...promoted,
							...(failure === "final_scopes" ? { approvedScopes: issued } : {}),
							...(failure === "final_revision"
								? { revision: "other-revision" }
								: {}),
							...(failure === "final_organizations"
								? { selectedTenantIds: [tenantIds[0]] }
								: {}),
							...(failure === "final_app" ? { appId: "other-app" } : {}),
						});
						return true;
					},
				);
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, request),
			).toMatchObject({ allowed: false });
			if (!["cas", "revoke"].includes(failure) && !failure.startsWith("final_"))
				expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});

		it("denies when pending approval expires during live provider checks", async () => {
			const candidate = stage();
			mocks.loadByUserId.mockImplementation(async () => {
				candidate.expiresAt = "2000-01-01T00:00:00.000Z";
				return {
					ok: true,
					data: { userTenants: tenantIds.map((tenantId) => ({ tenantId })) },
				};
			});
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, request),
			).toMatchObject({ allowed: false, reason: "consent_obsolete" });
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});

		it("accepts concurrent first requests only after the same bounded approval activates", async () => {
			stage();
			mocks.promoteMcpConsentPending
				.mockImplementationOnce(async (_db, promoted) => {
					mocks.getMcpConsentGrant.mockResolvedValue({ ...promoted });
					return true;
				})
				.mockResolvedValue(false);
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			const results = await Promise.all([
				verifyHumanMcpGrant({} as never, env, request),
				verifyHumanMcpGrant({} as never, env, request),
			]);
			for (const result of results)
				expect(result).toMatchObject({
					allowed: true,
					effectiveScopes: approved,
				});
			expect(mocks.promoteMcpConsentPending).toHaveBeenCalled();
			for (const [, promoted] of mocks.promoteMcpConsentPending.mock.calls)
				expect(promoted.approvedScopes).toEqual(approved);
		});

		it("fails closed when the pending approval cannot be read", async () => {
			stage();
			mocks.getMcpConsentPending.mockRejectedValue(
				new Error("ledger unavailable"),
			);
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, request),
			).toMatchObject({ allowed: false, reason: "provider_unavailable" });
			expect(mocks.searchConsents).not.toHaveBeenCalled();
		});
	});

	it.each(["revision", "organizations", "app", "revoke"])(
		"does not bypass the %s fence when enforcing a scope ceiling",
		async (failure) => {
			if (failure === "app") {
				const selection = await mocks.getMcpConsentSelection();
				mocks.getMcpConsentSelection.mockResolvedValue({
					...selection,
					appId: "wrong-app",
				});
			}
			if (failure === "revoke") {
				const selection = await mocks.getMcpConsentSelection();
				mocks.getMcpConsentSelection
					.mockResolvedValueOnce(selection)
					.mockResolvedValue(null);
			}
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			expect(
				await verifyHumanMcpGrant({} as never, env, {
					...input,
					...(failure === "revision"
						? { consentRevision: "00000000-0000-4000-8000-000000000002" }
						: {}),
					...(failure === "organizations"
						? { selectedTenantIds: [tenantIds[0]!] }
						: {}),
					supportsConsentScopeCeiling: true,
				}),
			).toMatchObject({
				allowed: false,
				reason:
					failure === "revision" || failure === "revoke"
						? "consent_obsolete"
						: "selection_mismatch",
			});
		},
	);

	it("fails closed when the active ceiling cannot be read", async () => {
		mocks.getMcpConsentGrant.mockRejectedValue(new Error("ledger unavailable"));
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				supportsConsentScopeCeiling: true,
			}),
		).toMatchObject({ allowed: false, reason: "provider_unavailable" });
		expect(mocks.searchConsents).not.toHaveBeenCalled();
	});

	it("requires explicit caller support before returning bounded authority", () => {
		const { resourceUrl: _resourceUrl, ...request } = input;
		expect(
			VerifyHumanMcpGrantInputSchema.parse(request).supportsConsentScopeCeiling,
		).toBeUndefined();
		expect(
			VerifyHumanMcpGrantInputSchema.parse({
				...request,
				supportsConsentScopeCeiling: true,
			}).supportsConsentScopeCeiling,
		).toBe(true);
		expect(
			VerifyHumanMcpGrantInputSchema.safeParse({
				...request,
				supportsConsentScopeCeiling: false,
			}).success,
		).toBe(false);
	});

	it("stages every non-empty read-only capability subset for a fictional non-admin member", async () => {
		const { stageHumanMcpConsent } = await import("./mcp-grant");
		const config = { scopeDescriptions: MCP_GRANULAR_CAPABILITY_SCOPES };
		const registered = toDescopeConnectionScopes(
			collectDescopeResourceScopes({ mcpConfig: config }),
			config,
		);
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: input.mcpServerId,
			type: "mcp",
			audienceWhitelist: [input.resourceUrl],
			approvedScopes: { connectionsScopes: registered },
		});
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: {
				roleNames: [],
				userTenants: [{ tenantId: tenantIds[0], roleNames: ["viewer"] }],
			},
		});
		mocks.getMemberByUserId.mockResolvedValue({
			status: "active",
			role: "viewer",
		});
		const read = registered
			.map((scope) => scope.name)
			.filter(
				(name) =>
					isReadConsentScope(name) && !(name in { profile: true, email: true }),
			);
		expect(read.length).toBeGreaterThan(0);
		for (let mask = 1; mask < 2 ** read.length; mask++) {
			const selected = read.filter((_, index) => Boolean(mask & (1 << index)));
			const revision = await stageHumanMcpConsent(
				{} as never,
				env,
				"fictional-viewer",
				StageHumanMcpConsentInputSchema.parse({
					clientId: input.clientId,
					resourceUrl: input.resourceUrl,
					selectedTenantIds: [tenantIds[0]!],
					approvedScopes: selected,
				}),
			);
			expect(revision).not.toBeNull();
			expect(mocks.stageMcpConsentPending).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({
					descopeUserId: "fictional-viewer",
					approvedScopes: [...selected].sort(),
					selectedTenantIds: [tenantIds[0]],
				}),
			);
		}
		expect(mocks.allowDescopeClientPartialScopes).toHaveBeenLastCalledWith(
			expect.anything(),
			"app-1",
		);
		expect(
			StageHumanMcpConsentInputSchema.safeParse({
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: [tenantIds[0]],
				approvedScopes: [],
			}).success,
		).toBe(false);
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
	});

	it("still stages a consent when the client's partial-scope patch fails", async () => {
		const { stageHumanMcpConsent } = await import("./mcp-grant");
		mocks.allowDescopeClientPartialScopes.mockRejectedValueOnce(
			new Error("Descope unavailable"),
		);
		const revision = await stageHumanMcpConsent(
			{} as never,
			env,
			input.descopeUserId,
			StageHumanMcpConsentInputSchema.parse({
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: tenantIds,
				approvedScopes: input.tokenScopes,
			}),
		);
		expect(revision).not.toBeNull();
	});

	it("refuses a new consent that selects a cancelled or retired organization", async () => {
		const { stageHumanMcpConsent } = await import("./mcp-grant");
		const stage = {
			resourceUrl: input.resourceUrl,
			clientId: input.clientId,
			approvedScopes: input.tokenScopes,
			selectedTenantIds: tenantIds,
		};
		expect(
			await stageHumanMcpConsent({} as never, env, input.descopeUserId, stage),
		).toMatch(/^[0-9a-f-]{36}$/);
		mocks.stageMcpConsentPending.mockClear();

		for (const lifecycle of [
			{ cancelledAt: "2026-10-22T10:47:19.000Z" },
			{ retiredAt: "2026-10-22T10:47:19.000Z" },
		]) {
			mocks.getOrganizationByDescopeId.mockImplementation(
				async (_db: unknown, tenantId: string) => ({
					id: orgIds[tenantIds.indexOf(tenantId)],
					descopeTenantId: tenantId,
					metadata: tenantId === tenantIds[1] ? lifecycle : {},
				}),
			);
			expect(
				await stageHumanMcpConsent(
					{} as never,
					env,
					input.descopeUserId,
					stage,
				),
			).toBeNull();
		}
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
	});

	it("does not join an orphaned verification from another request", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const server = await mocks.loadDescopeMcpServer();
		mocks.loadDescopeMcpServer.mockClear();
		let release!: (value: typeof server) => void;
		mocks.loadDescopeMcpServer.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		const orphan = verifyHumanMcpGrant({} as never, env, input);
		await vi.waitFor(() =>
			expect(mocks.loadDescopeMcpServer).toHaveBeenCalledTimes(1),
		);
		try {
			expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
				true,
			);
			expect(mocks.loadDescopeMcpServer).toHaveBeenCalledTimes(2);
		} finally {
			release(server);
			await orphan;
		}
	});

	it("keeps overlapping grant checks request-local and rechecks provider revocation after the TTL", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const results = await Promise.all(
			Array.from({ length: 24 }, () =>
				verifyHumanMcpGrant({} as never, env, input),
			),
		);
		expect(results.every((result) => result.allowed)).toBe(true);
		// No pending read is shared: each overlapping first request asked.
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(24);
		expect(mocks.getMcpConsentGrant).toHaveBeenCalledTimes(48);
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 30_001);
		try {
			expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
				allowed: false,
				reason: "provider_consent_missing",
			});
		} finally {
			clock.mockRestore();
		}
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(25);
	});

	it("gives every provider read a deadline inside the edge's 15 s budget", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const started = Date.now();
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		const deadlines = [
			mocks.loadDescopeMcpServer.mock.calls.at(-1)?.[2]?.deadline,
			mocks.searchDescopeMcpServerClients.mock.calls.at(-1)?.[2]?.deadline,
			mocks.managementClientOptions.mock.calls.at(-1)?.[0]?.deadline,
		];
		for (const deadline of deadlines) {
			expect(deadline).toBeGreaterThan(started);
			expect(deadline).toBeLessThanOrEqual(Date.now() + 10_000);
		}
	});

	it("serves repeat checks from kept provider facts while still reading the Tedix ledger", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		for (let call = 0; call < 5; call++)
			expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
				true,
			);
		expect(mocks.loadDescopeMcpServer).toHaveBeenCalledTimes(1);
		expect(mocks.searchDescopeMcpServerClients).toHaveBeenCalledTimes(1);
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
		expect(mocks.searchConsents).toHaveBeenCalledTimes(1);
		// The ledger is read (and re-read before allowing) on every request.
		expect(mocks.getMcpConsentGrant).toHaveBeenCalledTimes(12);
		// One resource read per request, plus the owner check on the one miss.
		expect(mocks.getMcpConsentResource).toHaveBeenCalledTimes(7);
	});

	it("ends access on the next request after a Tedix revoke or switch-off despite kept facts", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "revoked",
			selectedTenantIds: [],
			approvedScopes: [],
		});
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
	});

	it("ends access on the next request after membership removal despite kept facts", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		mocks.getMemberByUserId.mockResolvedValue({ status: "suspended" });
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});

	it("never keeps a failed or denied provider answer", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.loadByUserId.mockRejectedValueOnce(new Error("rate limited"));
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		mocks.searchConsents.mockResolvedValueOnce({ ok: true, data: [] });
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "provider_consent_missing",
		});
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(3);
	});

	it("judges each token's scopes and tenants against kept facts", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["mcp:work.read"],
			}),
		).toMatchObject({ allowed: false, reason: "scope_missing" });
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				selectedTenantIds: [...tenantIds, "tenant-3"],
			}),
		).toMatchObject({ allowed: false });
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
	});

	it("keeps provider facts per consent and forgets them on revoke", async () => {
		const { verifyHumanMcpGrant, revokeHumanMcpConsent } =
			await import("./mcp-grant");
		await verifyHumanMcpGrant({} as never, env, input);
		await verifyHumanMcpGrant({} as never, env, {
			...input,
			consentId: "consent-2",
		});
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(2);
		await revokeHumanMcpConsent({} as never, env, input.descopeUserId, {
			clientId: input.clientId,
			resourceUrl: input.resourceUrl,
		});
		await verifyHumanMcpGrant({} as never, env, input);
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(3);
	});

	it("does not share a decision across signed revisions or scopes", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const results = await Promise.all([
			verifyHumanMcpGrant({} as never, env, input),
			verifyHumanMcpGrant({} as never, env, {
				...input,
				consentRevision: "other",
			}),
			verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["mcp:work.read"],
			}),
		]);
		expect(results.map((result) => result.allowed)).toEqual([
			true,
			false,
			false,
		]);
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(3);
	});

	it("recovers a transient D1 overload before provider reads", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.getMcpConsentResource.mockRejectedValueOnce(
			new Error("query redacted", {
				cause: new Error("D1_ERROR: D1 DB is overloaded"),
			}),
		);
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		expect(mocks.getMcpConsentResource).toHaveBeenCalledTimes(3);
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
	});

	it("does not retain a failed verification for the next request", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.getMcpConsentResource.mockRejectedValueOnce(
			new Error("schema failure"),
		);
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
	});

	it("reads the grant ledger and memberships while the provider is asked", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const server = await mocks.loadDescopeMcpServer();
		mocks.loadDescopeMcpServer.mockClear();
		let resolveServer!: (value: typeof server) => void;
		mocks.loadDescopeMcpServer.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveServer = resolve;
				}),
		);
		const verification = verifyHumanMcpGrant({} as never, env, input);
		await vi.waitFor(() => {
			expect(mocks.getMcpConsentGrant).toHaveBeenCalledTimes(1);
			expect(mocks.getMcpConsentPending).toHaveBeenCalledTimes(1);
			expect(mocks.getOrganizationAggregatorGateways).toHaveBeenCalledTimes(1);
		});
		resolveServer(server);
		expect((await verification).allowed).toBe(true);
		// The active grant is re-read after every check before allowing.
		expect(mocks.getMcpConsentGrant).toHaveBeenCalledTimes(2);
	});

	it("starts live provider reads before registration returns and traces durations only", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const server = await mocks.loadDescopeMcpServer();
		mocks.loadDescopeMcpServer.mockClear();
		let resolveServer!: (value: typeof server) => void;
		mocks.loadDescopeMcpServer.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveServer = resolve;
				}),
		);
		const verification = verifyHumanMcpGrant({} as never, env, input);
		await vi.waitFor(() => {
			expect(mocks.loadDescopeMcpServer).toHaveBeenCalledTimes(1);
			expect(mocks.searchDescopeMcpServerClients).toHaveBeenCalledTimes(1);
			expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
			expect(mocks.searchConsents).toHaveBeenCalledTimes(1);
		});
		resolveServer(server);
		expect((await verification).allowed).toBe(true);
		expect(mocks.setAttribute.mock.calls.map(([name]) => name).sort()).toEqual([
			"tedix.mcp_grant.client_ms",
			"tedix.mcp_grant.consent_ms",
			"tedix.mcp_grant.provider_reads_ms",
			"tedix.mcp_grant.registered_scopes_ms",
			"tedix.mcp_grant.user_ms",
		]);
		for (const [, value] of mocks.setAttribute.mock.calls) {
			expect(typeof value).toBe("number");
			expect(value).toBeGreaterThanOrEqual(0);
		}
	});

	it("retains scope denial precedence when another concurrent provider read rejects", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.loadDescopeMcpServer.mockResolvedValueOnce({ id: "invalid" });
		mocks.searchConsents.mockRejectedValueOnce(
			new Error("provider unavailable"),
		);
		expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
			allowed: false,
			reason: "scope_missing",
			organizations: [],
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("fails closed when registration rejects during the concurrent wave", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.loadDescopeMcpServer.mockRejectedValueOnce(
			new Error("provider unavailable"),
		);
		expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
			allowed: false,
			reason: "provider_unavailable",
			organizations: [],
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("cannot authorize when timing instrumentation throws", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.setAttribute.mockImplementationOnce(() => {
			throw new Error("trace unavailable");
		});
		expect(await verifyHumanMcpGrant({} as never, env, input)).toEqual({
			allowed: false,
			reason: "provider_unavailable",
			organizations: [],
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("activates an exact pending token only after provider and membership checks", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		const candidate = {
			appId: "app-1",
			revision: input.consentRevision,
			expectedActiveRevision: "old",
			selectedTenantIds: tenantIds,
			approvedScopes: input.tokenScopes,
			expiresAt: "2999-01-01T00:00:00.000Z",
		};
		mocks.getMcpConsentSelection.mockResolvedValueOnce({
			revision: "old",
			status: "active",
		});
		mocks.getMcpConsentPending.mockResolvedValue(candidate);
		mocks.promoteMcpConsentPending.mockResolvedValue(true);
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: true,
		});
		expect(mocks.promoteMcpConsentPending).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				expectedActiveRevision: "old",
				revision: input.consentRevision,
				approvedScopes: input.tokenScopes,
			}),
		);
		expect(
			mocks.getMemberByUserId.mock.invocationCallOrder.at(-1),
		).toBeLessThan(mocks.promoteMcpConsentPending.mock.invocationCallOrder[0]!);
		expect(
			mocks.getOrganizationAggregatorGateways.mock.invocationCallOrder.at(-1),
		).toBeLessThan(mocks.promoteMcpConsentPending.mock.invocationCallOrder[0]!);
	});

	it.each([
		"provider",
		"membership",
		"gateway",
		"expired",
		"scopes",
		"organizations",
		"app",
		"cas",
		"revoke",
	])(
		"does not activate/allow a pending token after %s failure",
		async (failure) => {
			const { verifyHumanMcpGrant } = await import("./mcp-grant");
			mocks.getMcpConsentSelection.mockResolvedValue({
				revision: "old",
				status: "active",
			});
			mocks.getMcpConsentPending.mockResolvedValue({
				appId: failure === "app" ? "wrong" : "app-1",
				revision: input.consentRevision,
				expectedActiveRevision: "old",
				selectedTenantIds:
					failure === "organizations" ? [tenantIds[0]] : tenantIds,
				approvedScopes:
					failure === "scopes" ? ["mcp:work.read"] : input.tokenScopes,
				expiresAt:
					failure === "expired"
						? "2000-01-01T00:00:00.000Z"
						: "2999-01-01T00:00:00.000Z",
			});
			if (failure === "provider")
				mocks.searchConsents.mockResolvedValue({ ok: false });
			if (failure === "membership")
				mocks.getMemberByUserId.mockResolvedValue({ status: "inactive" });
			if (failure === "gateway")
				mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
			if (failure === "revoke")
				mocks.getMcpConsentSelection
					.mockResolvedValueOnce({ revision: "old", status: "active" })
					.mockResolvedValue({ revision: "revoked", status: "revoked" });
			expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
				allowed: false,
			});
			if (failure !== "cas" && failure !== "revoke")
				expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		},
	);

	it("does not require or reactivate an expired candidate for an already active token", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.getMcpConsentPending.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			expectedActiveRevision: "old",
			selectedTenantIds: tenantIds,
			approvedScopes: input.tokenScopes,
			expiresAt: "2000-01-01T00:00:00.000Z",
		});
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: true,
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("binds single-organization stage and issued tokens to the resource's owning organization", async () => {
		mocks.getMcpConsentResource.mockResolvedValue({
			slug: "org-one",
			organizationId: orgIds[0],
			descopeTenantId: tenantIds[0],
			metadata: {
				mcpConfig: {
					descopeResourceId: input.mcpServerId,
					protectedResourceMetadata: { scopes_supported: input.tokenScopes },
				},
			},
		});
		const {
			stageHumanMcpConsent,
			verifyHumanMcpGrant,
			forgetHumanMcpProviderFacts,
		} = await import("./mcp-grant");
		const stage = {
			resourceUrl: input.resourceUrl,
			clientId: input.clientId,
			approvedScopes: input.tokenScopes,
			selectedTenantIds: [tenantIds[1]!],
		};
		expect(
			await stageHumanMcpConsent({} as never, env, input.descopeUserId, stage),
		).toBeNull();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "active",
			selectedTenantIds: [tenantIds[0]],
			approvedScopes: input.tokenScopes,
		});
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				selectedTenantIds: [tenantIds[0]!],
			}),
		).toMatchObject({
			allowed: true,
			organizations: [{ organizationId: orgIds[0], gatewaySlug: "org-one" }],
		});
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
		forgetHumanMcpProviderFacts();
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				selectedTenantIds: [tenantIds[0]!],
			}),
		).toMatchObject({ allowed: false, reason: "provider_consent_missing" });
	});
	it("rejects a resource whose configured resource id differs from the edge", async () => {
		mocks.getMcpConsentResource.mockResolvedValue({
			metadata: {
				mcpConfig: { multiOrgConsent: true, descopeResourceId: "other" },
			},
		});
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
		});
		expect(mocks.searchConsents).not.toHaveBeenCalled();
	});

	it("stages and verifies a direct resource without a D1 advertised-scope override", async () => {
		const resource = {
			appId: "tenant-app",
			organizationId: orgIds[0],
			slug: "org-one",
			descopeTenantId: tenantIds[0],
			metadata: { mcpConfig: { descopeResourceId: input.mcpServerId } },
		};
		mocks.getMcpConsentResource.mockResolvedValue(resource);
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "active",
			selectedTenantIds: [tenantIds[0]],
			approvedScopes: input.tokenScopes,
		});
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		expect(
			await stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				resourceUrl: input.resourceUrl,
				clientId: input.clientId,
				selectedTenantIds: [tenantIds[0]!],
				approvedScopes: input.tokenScopes,
			}),
		).toMatch(/^[0-9a-f-]{36}$/);
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				selectedTenantIds: [tenantIds[0]!],
			}),
		).toMatchObject({ allowed: true });
		expect(mocks.loadDescopeMcpServer).toHaveBeenCalledTimes(2);
	});
	it.each([
		{
			label: "missing requested scope",
			provider: { connectionsScopes: [{ name: "mcp:work.read" }] },
		},
		{ label: "wrong resource id", id: "wrong" },
		{ label: "wrong audience", audience: "https://other.example/mcp" },
		{ label: "wrong resource type", type: "api" },
		{
			label: "malformed scope group",
			provider: { connectionsScopes: "mcp:apps.read" },
		},
		{
			label: "malformed scope name",
			provider: { connectionsScopes: [{ name: 4 }] },
		},
		{
			label: "attribute object is not a capability",
			provider: { attributesScopes: [{ name: "mcp:apps.read" }] },
		},
	])(
		"rejects $label before cleanup or revision replacement",
		async ({ provider, id, audience, type }) => {
			if (audience) {
				const resource = {
					appId: "connect-app",
					organizationId: orgIds[0],
					slug: "connect",
					metadata: {
						mcpConfig: {
							multiOrgConsent: true,
							descopeResourceId: input.mcpServerId,
						},
					},
				};
				mocks.getMcpConsentResource.mockImplementation(async (_db, key) =>
					key.resourceUrl && key.resourceUrl !== input.resourceUrl
						? null
						: resource,
				);
			}
			mocks.loadDescopeMcpServer.mockResolvedValue({
				id: id ?? input.mcpServerId,
				type: type ?? "mcp",
				audienceWhitelist: [audience ?? input.resourceUrl],
				approvedScopes: provider ?? {
					connectionsScopes: [{ name: "mcp:apps.read" }],
				},
			});
			const { stageHumanMcpConsent, verifyHumanMcpGrant } =
				await import("./mcp-grant");
			expect(
				await stageHumanMcpConsent({} as never, env, input.descopeUserId, {
					resourceUrl: input.resourceUrl,
					clientId: input.clientId,
					selectedTenantIds: tenantIds,
					approvedScopes: input.tokenScopes,
				}),
			).toBeNull();
			expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
				allowed: false,
			});
			expect(mocks.deleteConsents).not.toHaveBeenCalled();
			expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		},
	);
	it("fails closed on provider resource outage before deleting existing consent", async () => {
		mocks.loadDescopeMcpServer.mockRejectedValue(
			new Error("Provider resource unavailable"),
		);
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				resourceUrl: input.resourceUrl,
				clientId: input.clientId,
				selectedTenantIds: tenantIds,
				approvedScopes: input.tokenScopes,
			}),
		).rejects.toThrow("Provider resource unavailable");
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
	});

	it("returns only the two explicitly selected, active organization gateways", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: true,
				reason: "active",
				allowedTools: null,
				organizations: [
					{
						organizationId: orgIds[0],
						descopeTenantId: tenantIds[0],
						gatewaySlug: "org-one-unified",
					},
					{
						organizationId: orgIds[1],
						descopeTenantId: tenantIds[1],
						gatewaySlug: "org-two-unified",
					},
				],
			},
		);
		expect(mocks.getMcpConsentResource).toHaveBeenCalledWith(
			{},
			{ mcpServerId: input.mcpServerId },
		);
		expect(mocks.searchConsents).toHaveBeenCalledWith({
			userId: input.descopeUserId,
			consentId: input.consentId,
		});
	});

	it("checks dynamic write exceptions at consent and again for an existing grant", async () => {
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		const scopes = ["mcp:apps.write"];
		const server = await mocks.loadDescopeMcpServer();
		server.approvedScopes.connectionsScopes.push({ name: scopes[0] });
		const resource = await mocks.getMcpConsentResource();
		resource.metadata.mcpConfig.protectedResourceMetadata.scopes_supported.push(
			scopes[0],
		);
		const selection = await mocks.getMcpConsentSelection();
		selection.approvedScopes = scopes;
		const consent = await mocks.searchConsents();
		consent.data[0].scopes = scopes;
		const stage = {
			resourceUrl: input.resourceUrl,
			clientId: input.clientId,
			selectedTenantIds: tenantIds,
			approvedScopes: scopes,
		};
		const grant = { ...input, tokenScopes: scopes };
		const entries = [
			{
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			},
		];
		for (const [policy, allowed] of [
			[undefined, false],
			[{ mode: "audit", entries }, true],
			[{ mode: "audit", entries: [] }, false],
			[{ mode: "enforce", entries }, true],
			[
				{
					mode: "enforce",
					entries: [
						{
							...entries[0],
							expiresAt: new Date(Date.now() - 1000).toISOString(),
						},
					],
				},
				false,
			],
		] as const) {
			mocks.getOrganizationByDescopeId.mockImplementation(
				async (_db: unknown, tenantId: string) => ({
					id: orgIds[tenantIds.indexOf(tenantId)],
					descopeTenantId: tenantId,
					metadata: { mcpInboundClientPolicy: policy },
				}),
			);
			expect(
				(await stageHumanMcpConsent(
					{} as never,
					env,
					input.descopeUserId,
					stage,
				)) !== null,
			).toBe(allowed);
			expect(await verifyHumanMcpGrant({} as never, env, grant)).toMatchObject(
				allowed
					? { allowed: true }
					: { allowed: false, reason: "client_not_allowed" },
			);
		}
	});

	it("applies each selected organization's inbound client policy at consent and on every grant check", async () => {
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		const stage = {
			resourceUrl: input.resourceUrl,
			clientId: input.clientId,
			approvedScopes: input.tokenScopes,
			selectedTenantIds: tenantIds,
		};
		const withPolicy = (policy: unknown) =>
			mocks.getOrganizationByDescopeId.mockImplementation(
				async (_db: unknown, tenantId: string) => ({
					id: orgIds[tenantIds.indexOf(tenantId)],
					descopeTenantId: tenantId,
					metadata:
						tenantId === tenantIds[1] ? { mcpInboundClientPolicy: policy } : {},
				}),
			);
		const future = new Date(Date.now() + 86_400_000).toISOString();
		const past = new Date(Date.now() - 1000).toISOString();
		const cases: Array<[string, unknown, boolean]> = [
			["audit with no entries", { mode: "audit", entries: [] }, true],
			[
				"enforce listing this exact client",
				{
					mode: "enforce",
					entries: [
						{
							mcpServerId: input.mcpServerId,
							clientId: input.clientId,
							expiresAt: future,
						},
					],
				},
				true,
			],
			["enforce with no entries", { mode: "enforce", entries: [] }, false],
			[
				"enforce with an expired exception",
				{
					mode: "enforce",
					entries: [
						{
							mcpServerId: input.mcpServerId,
							clientId: input.clientId,
							expiresAt: past,
						},
					],
				},
				false,
			],
			[
				"enforce listing the client for another server",
				{
					mode: "enforce",
					entries: [
						{
							mcpServerId: "other-server",
							clientId: input.clientId,
							expiresAt: future,
						},
					],
				},
				false,
			],
			[
				"enforce listing a client that differs only by case",
				{
					mode: "enforce",
					entries: [
						{
							mcpServerId: input.mcpServerId,
							clientId: input.clientId.toUpperCase(),
							expiresAt: future,
						},
					],
				},
				false,
			],
			// A malformed stored policy admits nothing until an admin rewrites it.
			["a malformed policy", { mode: "enforce" }, false],
			["an unknown mode", { mode: "off", entries: [] }, false],
		];
		for (const [label, policy, allowed] of cases) {
			withPolicy(policy);
			mocks.stageMcpConsentPending.mockClear();
			const revision = await stageHumanMcpConsent(
				{} as never,
				env,
				input.descopeUserId,
				stage,
			);
			expect(revision === null, label).toBe(!allowed);
			expect(mocks.stageMcpConsentPending.mock.calls.length, label).toBe(
				allowed ? 1 : 0,
			);
			const decision = await verifyHumanMcpGrant({} as never, env, input);
			expect(decision, label).toEqual(
				allowed
					? expect.objectContaining({ allowed: true, reason: "active" })
					: { allowed: false, reason: "client_not_allowed", organizations: [] },
			);
		}
	});

	it("records the admin inventory at consent and for unlisted clients at grant checks, never changing the decision", async () => {
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		const future = new Date(Date.now() + 86_400_000).toISOString();
		const listed = {
			mode: "enforce",
			entries: [
				{
					mcpServerId: input.mcpServerId,
					clientId: input.clientId,
					expiresAt: future,
				},
			],
		};
		const withPolicy = (policy: unknown) =>
			mocks.getOrganizationByDescopeId.mockImplementation(
				async (_db: unknown, tenantId: string) => ({
					id: orgIds[tenantIds.indexOf(tenantId)],
					descopeTenantId: tenantId,
					metadata:
						policy === undefined ? {} : { mcpInboundClientPolicy: policy },
				}),
			);
		const stage = {
			resourceUrl: input.resourceUrl,
			clientId: input.clientId,
			approvedScopes: input.tokenScopes,
			selectedTenantIds: tenantIds,
		};

		// No policy: consent records each organization; grant checks record nothing.
		withPolicy(undefined);
		mocks.recordMcpInboundClientAttempt.mockClear();
		await stageHumanMcpConsent({} as never, env, input.descopeUserId, stage);
		expect(mocks.recordMcpInboundClientAttempt).toHaveBeenCalledTimes(2);
		expect(mocks.recordMcpInboundClientAttempt).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				organizationId: orgIds[0],
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				stage: "consent",
				mode: "none",
				allowed: true,
			}),
		);
		mocks.recordMcpInboundClientAttempt.mockClear();
		await verifyHumanMcpGrant({} as never, env, input);
		expect(mocks.recordMcpInboundClientAttempt).not.toHaveBeenCalled();

		// A listed client is not written on grant checks.
		withPolicy(listed);
		await verifyHumanMcpGrant({} as never, env, input);
		expect(mocks.recordMcpInboundClientAttempt).not.toHaveBeenCalled();

		// An unlisted client in audit mode is written through the deferral hook.
		withPolicy({ mode: "audit", entries: [] });
		const deferred: Promise<unknown>[] = [];
		const audited = await verifyHumanMcpGrant({} as never, env, input, {
			defer: (promise) => deferred.push(promise),
		});
		expect(audited.allowed).toBe(true);
		expect(deferred).toHaveLength(2);
		expect(mocks.recordMcpInboundClientAttempt).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ stage: "grant", mode: "audit", listed: false }),
		);

		// A failed inventory write never turns a denial into access or back.
		mocks.recordMcpInboundClientAttempt.mockRejectedValue(new Error("D1 down"));
		withPolicy({ mode: "enforce", entries: [] });
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: false,
				reason: "client_not_allowed",
				organizations: [],
			},
		);
		withPolicy(listed);
		expect(
			await stageHumanMcpConsent({} as never, env, input.descopeUserId, stage),
		).not.toBeNull();
		mocks.recordMcpInboundClientAttempt.mockResolvedValue(undefined);
	});

	it("rejects a client not registered to this MCP resource", async () => {
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "app-1",
				mcpServerId: "different-server",
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
			},
		]);
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({
			allowed: false,
			reason: "client_not_registered",
		});
		expect(mocks.searchConsents).toHaveBeenCalledWith({
			userId: input.descopeUserId,
			consentId: input.consentId,
		});
	});

	it("rejects a consent issued to another client", async () => {
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "different-app",
					userId: input.descopeUserId,
					scopes: input.tokenScopes,
				},
			],
		});
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({ allowed: false, reason: "selection_mismatch" });
	});

	it("rejects the same unexpired token after its consent is revoked", async () => {
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: false,
				reason: "provider_consent_missing",
				organizations: [],
			},
		);
	});

	it("does not suggest OAuth recovery when provider consent is missing and membership is denied", async () => {
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
		mocks.getMemberByUserId.mockResolvedValue({ status: "inactive" });
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});

	it("rejects an older two-organization token after a one-organization replacement", async () => {
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: "00000000-0000-4000-8000-000000000002",
			status: "active",
			selectedTenantIds: [tenantIds[0]],
			approvedScopes: input.tokenScopes,
		});
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: false,
				reason: "consent_obsolete",
				organizations: [],
			},
		);
	});

	it("allows two installs of one client with their own grants and exact authority", async () => {
		const second = {
			...input,
			consentRevision: "00000000-0000-4000-8000-000000000002",
			selectedTenantIds: [tenantIds[0]!],
		};
		const grants = new Map([
			[
				input.consentRevision,
				{
					appId: "app-1",
					revision: input.consentRevision,
					selectedTenantIds: tenantIds,
					approvedScopes: input.tokenScopes,
				},
			],
			[
				second.consentRevision,
				{
					appId: "app-1",
					revision: second.consentRevision,
					selectedTenantIds: [tenantIds[0]],
					approvedScopes: input.tokenScopes,
				},
			],
		]);
		mocks.getMcpConsentGrant.mockImplementation(
			async (_db: unknown, key: { revision: string }) =>
				grants.get(key.revision) ?? null,
		);
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({ allowed: true });
		await expect(
			verifyHumanMcpGrant({} as never, env, second),
		).resolves.toMatchObject({ allowed: true });
		// Each grant keeps its own organizations: no mixing between installs.
		await expect(
			verifyHumanMcpGrant({} as never, env, {
				...second,
				selectedTenantIds: tenantIds,
			}),
		).resolves.toMatchObject({ allowed: false, reason: "selection_mismatch" });
		grants.clear();
		for (const token of [input, second])
			await expect(
				verifyHumanMcpGrant({} as never, env, token),
			).resolves.toMatchObject({
				allowed: false,
				reason: "consent_obsolete",
			});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("judges a re-sign-in without a Tedix selection against the person's newest live grant", async () => {
		const newer = {
			appId: "app-1",
			revision: "00000000-0000-4000-8000-000000000002",
			selectedTenantIds: [tenantIds[0]!],
			approvedScopes: ["mcp:apps.read"],
			selectedTools: null,
		};
		const older = {
			appId: "app-1",
			revision: input.consentRevision,
			selectedTenantIds: tenantIds,
			approvedScopes: ["mcp:apps.read"],
			selectedTools: null,
		};
		mocks.listMcpConsentGrants.mockResolvedValue([newer, older]);
		mocks.getMcpConsentGrant.mockImplementation(
			async (_db: unknown, key: { revision: string }) =>
				[newer, older].find((grant) => grant.revision === key.revision) ?? null,
		);
		// The provider consent already holds a wider scope; the grant caps it.
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes: ["mcp:apps.read", "mcp:work.read"],
				},
			],
		});
		const {
			consentRevision: _revision,
			selectedTenantIds: _selected,
			resourceUrl: _resourceUrl,
			...token
		} = input;
		const resignIn = VerifyHumanMcpGrantInputSchema.parse({
			...token,
			tokenScopes: ["mcp:apps.read", "mcp:work.read"],
			supportsConsentScopeCeiling: true,
			inheritExistingGrant: true,
		});
		const { verifyHumanMcpGrant, forgetHumanMcpProviderFacts } =
			await import("./mcp-grant");
		const allowed = await verifyHumanMcpGrant({} as never, env, resignIn);
		expect(VerifyHumanMcpGrantResultSchema.parse(allowed)).toMatchObject({
			allowed: true,
			consentRevision: newer.revision,
			effectiveScopes: ["mcp:apps.read"],
			organizations: [{ descopeTenantId: tenantIds[0] }],
		});
		expect(mocks.listMcpConsentGrants).toHaveBeenCalledWith(expect.anything(), {
			descopeUserId: input.descopeUserId,
			mcpServerId: input.mcpServerId,
			clientId: input.clientId,
		});
		// Provider consent for another client never borrows this client's grant.
		forgetHumanMcpProviderFacts();
		mocks.searchConsents.mockResolvedValueOnce({
			ok: true,
			data: [
				{
					...older,
					id: input.consentId,
					appId: "app-2",
					userId: input.descopeUserId,
					scopes: ["mcp:apps.read"],
				},
			],
		});
		await expect(
			verifyHumanMcpGrant({} as never, env, resignIn),
		).resolves.toMatchObject({ allowed: false, reason: "selection_mismatch" });
		// An ended or expired sign-in is never inherited. Its unused provider
		// consent is deleted, so the client's next sign-in shows the consent screen.
		mocks.listMcpConsentGrants.mockResolvedValue([]);
		mocks.searchConsents.mockResolvedValueOnce({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes: ["mcp:apps.read"],
				},
			],
		});
		mocks.isMcpConsentAppInUse.mockResolvedValue(false);
		await expect(
			verifyHumanMcpGrant({} as never, env, resignIn),
		).resolves.toMatchObject({
			allowed: false,
			reason: "provider_consent_missing",
		});
		expect(mocks.deleteConsents).toHaveBeenCalledExactlyOnceWith({
			appId: "app-1",
			userIds: [input.descopeUserId],
		});
		// A consent already gone, or still used by another sign-in, is kept and
		// the token refused without asking the client to sign in again.
		mocks.searchConsents.mockResolvedValueOnce({ ok: true, data: [] });
		await expect(
			verifyHumanMcpGrant({} as never, env, resignIn),
		).resolves.toEqual({
			allowed: false,
			reason: "grant_missing",
			organizations: [],
		});
		mocks.isMcpConsentAppInUse.mockResolvedValue(true);
		await expect(
			verifyHumanMcpGrant({} as never, env, resignIn),
		).resolves.toMatchObject({ allowed: false, reason: "grant_missing" });
		expect(mocks.deleteConsents).toHaveBeenCalledOnce();
		mocks.deleteConsents.mockClear();
		// An unreadable ledger is a retry, not a refusal.
		mocks.listMcpConsentGrants.mockRejectedValue(new Error("D1 down"));
		await expect(
			verifyHumanMcpGrant({} as never, env, resignIn),
		).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
	});

	it.each(["invited", "pending", "inactive"])(
		"does not stage consent for a %s member, even with provider tenant membership",
		async (status) => {
			const { stageHumanMcpConsent } = await import("./mcp-grant");
			mocks.getMemberByUserId.mockResolvedValue({ status });
			await expect(
				stageHumanMcpConsent({} as never, env, input.descopeUserId, {
					clientId: input.clientId,
					resourceUrl: input.resourceUrl,
					selectedTenantIds: tenantIds,
					approvedScopes: ["mcp:apps.read"],
				}),
			).resolves.toBeNull();
			expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
			expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		},
	);

	it("stages only a verified client's exact member organizations and scopes, then revokes them", async () => {
		const { stageHumanMcpConsent, revokeHumanMcpConsent } =
			await import("./mcp-grant");
		const revision = await stageHumanMcpConsent(
			{} as never,
			env,
			input.descopeUserId,
			{
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: [...tenantIds],
				approvedScopes: ["mcp:work.read", "mcp:apps.read"],
			},
		);
		expect(revision).toMatch(/^[0-9a-f-]{36}$/);
		expect(mocks.stageMcpConsentPending).toHaveBeenCalledWith(
			expect.anything(),
			{
				descopeUserId: input.descopeUserId,
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				appId: "app-1",
				clientName: null,
				device: null,
				revision,
				expectedActiveRevision: input.consentRevision,
				expiresAt: expect.any(String),
				selectedTenantIds: [...tenantIds].sort(),
				approvedScopes: ["mcp:apps.read", "mcp:work.read"],
				selectedTools: null,
			},
		);
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: [...tenantIds],
				approvedScopes: ["platform:admin"],
			}),
		).resolves.toBeNull();
		const revoked = await revokeHumanMcpConsent(
			{} as never,
			env,
			input.descopeUserId,
			{ clientId: input.clientId, resourceUrl: input.resourceUrl },
		);
		expect(revoked).not.toBe(revision);
		expect(mocks.replaceMcpConsentSelection).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				status: "revoked",
				selectedTenantIds: [],
				approvedScopes: [],
			}),
		);
	});

	it("stages without deleting provider consent or replacing active access", async () => {
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		const revision = await stageHumanMcpConsent(
			{} as never,
			env,
			input.descopeUserId,
			{
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: tenantIds,
				approvedScopes: ["mcp:apps.read"],
			},
		);
		expect(revision).toBeTruthy();
		expect(mocks.searchConsents).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: true,
		});
	});

	it("does not stage an inbound app absent from the resource's verified client inventory", async () => {
		mocks.searchDescopeMcpServerClients.mockResolvedValue([]);
		const { stageHumanMcpConsent } = await import("./mcp-grant");
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: "TPAunregistered",
				resourceUrl: input.resourceUrl,
				selectedTenantIds: tenantIds,
				approvedScopes: ["mcp:apps.read"],
			}),
		).resolves.toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
	});

	it("does not stage for forged membership", async () => {
		const { stageHumanMcpConsent } = await import("./mcp-grant");
		expect(
			await stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: ["nonmember"],
				approvedScopes: ["mcp:apps.read"],
			}),
		).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
	});

	it("resolves a Descope app ID to the verified canonical client before staging or revoking", async () => {
		const { stageHumanMcpConsent, revokeHumanMcpConsent } =
			await import("./mcp-grant");
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "TPAclient1",
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				status: "verified",
			},
		]);
		const revision = await stageHumanMcpConsent(
			{} as never,
			env,
			input.descopeUserId,
			{
				clientId: "TPAclient1",
				resourceUrl: input.resourceUrl,
				selectedTenantIds: [...tenantIds],
				approvedScopes: ["mcp:apps.read"],
			},
		);
		expect(revision).toBeTruthy();
		expect(mocks.searchDescopeMcpServerClients).toHaveBeenCalledWith(env, {
			mcpServerId: input.mcpServerId,
		});
		expect(mocks.stageMcpConsentPending).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				appId: "TPAclient1",
				clientId: input.clientId,
			}),
		);
		await revokeHumanMcpConsent({} as never, env, input.descopeUserId, {
			clientId: "TPAclient1",
			resourceUrl: input.resourceUrl,
		});
		expect(mocks.replaceMcpConsentSelection).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				appId: "TPAclient1",
				clientId: input.clientId,
				status: "revoked",
			}),
		);

		mocks.replaceMcpConsentSelection.mockClear();
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "TPAclient1",
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				status: "unverified",
			},
		]);
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: "TPAclient1",
				resourceUrl: input.resourceUrl,
				selectedTenantIds: [...tenantIds],
				approvedScopes: ["mcp:apps.read"],
			}),
		).resolves.toBeNull();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "TPAclient1",
				mcpServerId: "other-server",
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				status: "verified",
			},
		]);
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: "TPAclient1",
				resourceUrl: input.resourceUrl,
				selectedTenantIds: [...tenantIds],
				approvedScopes: ["mcp:apps.read"],
			}),
		).resolves.toBeNull();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
	});

	it("rejects a selected tenant lost from Descope or D1 membership", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { userTenants: [{ tenantId: tenantIds[0] }] },
		});
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { userTenants: tenantIds.map((tenantId) => ({ tenantId })) },
		});
		mocks.getMemberByUserId
			.mockResolvedValueOnce({ status: "active" })
			.mockResolvedValueOnce({ status: "inactive" });
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});

	it("rejects scope expansion and provider failure", async () => {
		const { verifyHumanMcpGrant } = await import("./mcp-grant");
		await expect(
			verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["mcp:apps.read", "mcp:apps.write"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "scope_missing" });
		mocks.searchConsents.mockRejectedValue(new Error("Descope unavailable"));
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: false,
				reason: "provider_unavailable",
				organizations: [],
			},
		);
	});
});

describe("human authorization management", () => {
	const row = {
		descopeUserId: "user-1",
		mcpServerId: "server-1",
		clientId: "client-1",
		appId: "app-1",
		revision: input.consentRevision,
		status: "active",
		selectedTenantIds: ["tenant-1"],
		approvedScopes: ["mcp:apps.read"],
		updatedAt: "today",
	};
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.getMcpConsentResource.mockResolvedValue({
			metadata: { mcpConfig: { descopeResourceId: "server-1" } },
		});
		mocks.listMcpConsentSelections.mockResolvedValue([row]);
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				mcpServerId: "server-1",
				clientId: "client-1",
				id: "app-1",
				status: "verified",
				name: "ChatGPT",
			},
		]);
	});
	it("reports expiry and blocked grants despite recent successful calls, scoped to this person and resource", async () => {
		const { listHumanMcpAuthorizations } = await import("./mcp-grant");
		mocks.getMcpConsentResource.mockResolvedValue({
			appId: "gateway",
			metadata: { mcpConfig: { descopeResourceId: "server-1" } },
		});
		const now = Math.floor(Date.now() / 1000);
		mocks.listAnalyticsAuditActivityWindow.mockResolvedValue([
			{
				action: "mcp.tool.error",
				actorType: "user",
				actorId: "user-1",
				clientId: "client-1",
				timestamp: now,
			},
			{
				action: "mcp.tool.execute",
				actorType: "user",
				actorId: "other",
				clientId: "client-1",
				timestamp: now,
			},
			{
				action: "mcp.tool.execute",
				actorType: "user",
				actorId: "user-1",
				clientId: "other",
				timestamp: now,
			},
			{
				action: "mcp.tool.execute",
				actorType: "user",
				actorId: "user-1",
				clientId: "client-1",
				timestamp: now - 60,
			},
		]);
		const consent = {
			appId: "app-1",
			userId: "user-1",
			scopes: ["mcp:apps.read"],
			ExpireTime: now + 300,
		};
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [consent] });
		const read = () =>
			listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
				resourceUrl: "https://connect.example.com/mcp",
				organizationId: "org-1",
			});
		expect((await read()).items[0]).toMatchObject({
			providerStatus: "present",
			expiresAt: new Date(consent.ExpireTime * 1000).toISOString(),
			lastSuccessfulCallAt: new Date((now - 60) * 1000).toISOString(),
		});
		expect(mocks.listAnalyticsAuditActivityWindow).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				organizationId: "org-1",
				actorId: "user-1",
				appId: "gateway",
				limit: 100,
			}),
		);
		expect(mocks.listMcpConsentSelections).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				descopeUserId: "user-1",
				mcpServerId: "server-1",
			}),
		);
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [{ ...consent, ExpireTime: now - 1 }],
		});
		expect((await read()).items[0]).toMatchObject({
			providerStatus: "missing",
		});
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [{ ...consent, blocked: true }],
		});
		expect((await read()).items[0]).toMatchObject({
			providerStatus: "missing",
			expiresAt: null,
		});
		mocks.searchConsents.mockRejectedValue(new Error("offline"));
		expect((await read()).items[0]).toMatchObject({
			providerStatus: "unavailable",
			expiresAt: null,
		});
	});
	it("does not call a staged row connected before exact provider consent exists", async () => {
		const { listHumanMcpAuthorizations } = await import("./mcp-grant");
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [{ appId: "app-1", userId: "other", scopes: ["mcp:apps.read"] }],
		});
		expect(
			await listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
			}),
		).toMatchObject({
			items: [{ providerStatus: "missing", clientName: "ChatGPT" }],
		});
		expect(mocks.listMcpConsentSelections).toHaveBeenCalledWith(
			{},
			{
				descopeUserId: "user-1",
				limit: 21,
				offset: 0,
			},
		);
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [{ appId: "app-1", userId: "user-1", scopes: ["mcp:apps.read"] }],
		});
		expect(
			await listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
			}),
		).toMatchObject({ items: [{ providerStatus: "present" }] });
		mocks.searchConsents.mockRejectedValue(new Error("down"));
		expect(
			await listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
			}),
		).toMatchObject({
			items: [{ providerStatus: "unavailable", clientName: "ChatGPT" }],
		});
	});
	it("keeps disabled application identity without consulting provider consent", async () => {
		const { listHumanMcpAuthorizations } = await import("./mcp-grant");
		mocks.listMcpConsentSelections.mockResolvedValue([
			{ ...row, status: "revoked", selectedTenantIds: [], approvedScopes: [] },
		]);
		expect(
			await listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
			}),
		).toMatchObject({
			items: [
				{
					clientName: "ChatGPT",
					status: "revoked",
					providerStatus: "not_checked",
					selectedTenantIds: [],
					approvedScopes: [],
				},
			],
		});
		expect(mocks.searchDescopeMcpServerClients).toHaveBeenCalledWith(env, {
			mcpServerId: "server-1",
			clientId: "client-1",
		});
		expect(mocks.searchConsents).not.toHaveBeenCalled();
	});
	it.each([
		{ mcpServerId: "other" },
		{ clientId: "other" },
		{ id: "other" },
		{ status: "pending" },
	])(
		"does not label a disabled grant from mismatched registration %j",
		async (mismatch) => {
			const { listHumanMcpAuthorizations } = await import("./mcp-grant");
			mocks.listMcpConsentSelections.mockResolvedValue([
				{
					...row,
					status: "revoked",
					selectedTenantIds: [],
					approvedScopes: [],
				},
			]);
			mocks.searchDescopeMcpServerClients.mockResolvedValue([
				{
					mcpServerId: "server-1",
					clientId: "client-1",
					id: "app-1",
					status: "verified",
					name: "Wrong application",
					...mismatch,
				},
			]);
			expect(
				await listHumanMcpAuthorizations({} as never, env, "user-1", {
					limit: 20,
					offset: 0,
				}),
			).toMatchObject({
				items: [{ clientName: null, providerStatus: "not_checked" }],
			});
			expect(mocks.searchConsents).not.toHaveBeenCalled();
		},
	);
	it("rejects ambiguous disabled names and keeps metadata failures distinct from access", async () => {
		const { listHumanMcpAuthorizations } = await import("./mcp-grant");
		mocks.listMcpConsentSelections.mockResolvedValue([
			{ ...row, status: "revoked", selectedTenantIds: [], approvedScopes: [] },
		]);
		const client = {
			mcpServerId: "server-1",
			clientId: "client-1",
			id: "app-1",
			status: "verified",
			name: "ChatGPT",
		};
		mocks.searchDescopeMcpServerClients.mockResolvedValue([client, client]);
		expect(
			await listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
			}),
		).toMatchObject({
			items: [{ clientName: null, providerStatus: "not_checked" }],
		});
		mocks.searchDescopeMcpServerClients.mockRejectedValue(
			new Error("metadata down"),
		);
		expect(
			await listHumanMcpAuthorizations({} as never, env, "user-1", {
				limit: 20,
				offset: 0,
			}),
		).toMatchObject({
			items: [
				{
					clientName: null,
					status: "revoked",
					providerStatus: "not_checked",
					selectedTenantIds: [],
					approvedScopes: [],
				},
			],
		});
		expect(mocks.searchConsents).not.toHaveBeenCalled();
	});
	it("disables owned revision without client registration, releasing unused provider consent", async () => {
		const { disableHumanMcpAuthorization } = await import("./mcp-grant");
		mocks.disableMcpConsentSelection.mockResolvedValue({
			...row,
			revision: "next",
		});
		expect(
			await disableHumanMcpAuthorization({} as never, env, "user-1", {
				mcpServerId: "server-1",
				clientId: "client-1",
				expectedRevision: input.consentRevision,
			}),
		).toBe("next");
		expect(mocks.disableMcpConsentSelection).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				descopeUserId: "user-1",
				expectedRevision: input.consentRevision,
			}),
		);
		expect(mocks.searchDescopeMcpServerClients).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).toHaveBeenCalledExactlyOnceWith({
			appId: "app-1",
			userIds: ["user-1"],
		});
		mocks.disableMcpConsentSelection.mockResolvedValueOnce(null);
		expect(
			await disableHumanMcpAuthorization({} as never, env, "user-1", {
				mcpServerId: "other",
				clientId: "client-1",
				expectedRevision: input.consentRevision,
			}),
		).toBeNull();
	});
});

describe("explicit human platform administration", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		useLatestSelectionAsOnlyGrant();
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: input.mcpServerId,
			type: "mcp",
			audienceWhitelist: [input.resourceUrl],
			approvedScopes: {
				permissionsScopes: [{ name: "platform:admin" }],
				connectionsScopes: [{ name: "mcp:apps.read" }],
			},
		});
		mocks.getMcpConsentResource.mockResolvedValue({
			appId: "connect-app",
			organizationId: orgIds[0],
			metadata: {
				mcpConfig: {
					multiOrgConsent: true,
					descopeResourceId: input.mcpServerId,
				},
			},
		});
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "app-1",
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				status: "verified",
			},
		]);
		mocks.getOrganizationByDescopeId.mockImplementation(
			async (_db: unknown, tenantId: string) => ({
				id: orgIds[tenantIds.indexOf(tenantId)],
				descopeTenantId: tenantId,
				metadata: {
					mcpInboundClientPolicy: {
						mode: "enforce",
						entries: [
							{
								mcpServerId: input.mcpServerId,
								clientId: input.clientId,
								expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
							},
						],
					},
				},
			}),
		);
		mocks.getMemberByUserId.mockResolvedValue({ status: "active" });
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([
				[orgIds[0], { slug: "tedix" }],
				[orgIds[1], { slug: "sample" }],
			]),
		);
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					id: input.consentId,
					appId: "app-1",
					userId: input.descopeUserId,
					scopes: ["platform:admin"],
				},
			],
		});
		mocks.deleteConsents.mockResolvedValue({ ok: true });
		mocks.getMcpConsentPending.mockResolvedValue(null);
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "active",
			selectedTenantIds: tenantIds,
			approvedScopes: ["platform:admin"],
		});
	});
	it.each([[], ["owner"], ["admin"]])(
		"rejects platform consent for project roles %j even with a tenant platform role",
		async (...roles) => {
			mocks.loadByUserId.mockResolvedValue({
				ok: true,
				data: {
					roleNames: roles.flat(),
					userTenants: tenantIds.map((tenantId) => ({
						tenantId,
						roleNames: ["platform-admin"],
					})),
				},
			});
			const { stageHumanMcpConsent, verifyHumanMcpGrant } =
				await import("./mcp-grant");
			await expect(
				stageHumanMcpConsent({} as never, env, input.descopeUserId, {
					clientId: input.clientId,
					resourceUrl: input.resourceUrl,
					selectedTenantIds: tenantIds,
					approvedScopes: ["platform:admin"],
				}),
			).resolves.toBeNull();
			await expect(
				verifyHumanMcpGrant({} as never, env, {
					...input,
					tokenScopes: ["platform:admin"],
				}),
			).resolves.toMatchObject({ allowed: false, reason: "scope_missing" });
			expect(mocks.deleteConsents).not.toHaveBeenCalled();
		},
	);
	it("does not let platform authority bypass selected organization membership or revision fences", async () => {
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: {
				roleNames: ["platform-admin"],
				userTenants: [{ tenantId: tenantIds[0] }],
			},
		});
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: tenantIds,
				approvedScopes: ["platform:admin"],
			}),
		).resolves.toBeNull();
		await expect(
			verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["platform:admin"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "membership_missing" });
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: {
				roleNames: ["platform-admin"],
				userTenants: tenantIds.map((tenantId) => ({ tenantId })),
			},
		});
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: "different",
			status: "active",
			selectedTenantIds: tenantIds,
			approvedScopes: ["platform:admin"],
		});
		await expect(
			verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["platform:admin"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "consent_obsolete" });
	});

	it("allows a fresh project platform admin's explicit grant, and rejects it immediately after role removal", async () => {
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: {
				roleNames: ["platform-admin"],
				userTenants: tenantIds.map((tenantId) => ({ tenantId })),
			},
		});
		const { stageHumanMcpConsent, verifyHumanMcpGrant } =
			await import("./mcp-grant");
		await expect(
			stageHumanMcpConsent({} as never, env, input.descopeUserId, {
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
				selectedTenantIds: tenantIds,
				approvedScopes: ["platform:admin"],
			}),
		).resolves.toMatch(/^[0-9a-f-]{36}$/);
		await expect(
			verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["platform:admin"],
			}),
		).resolves.toMatchObject({ allowed: true });
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: {
				roleNames: [],
				userTenants: tenantIds.map((tenantId) => ({ tenantId })),
			},
		});
		await expect(
			verifyHumanMcpGrant({} as never, env, {
				...input,
				tokenScopes: ["platform:admin"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "scope_missing" });
	});
});
