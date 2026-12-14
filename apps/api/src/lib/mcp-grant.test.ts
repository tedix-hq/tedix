import {
	VerifyHumanMcpGrantInputSchema,
	VerifyHumanMcpGrantResultSchema,
} from "@tedix/api-contract/schemas/mcp-grant";
import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { forgetHumanMcpProviderFacts } from "./mcp-grant";

const mocks = vi.hoisted(() => ({
	setAttribute: vi.fn(),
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
	finalizeMcpConsentGrant: vi.fn((db: unknown, key: unknown) =>
		mocks.getMcpConsentGrant(db, key),
	),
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
	finalizeMcpConsentGrant: mocks.finalizeMcpConsentGrant,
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
beforeEach(() => {
	forgetHumanMcpProviderFacts();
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

	it("verifies a Minimal profile/email grant without granting operational scopes", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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

	it.each([undefined, { slug: "" }])(
		"does not stage a multi-org selection with an unusable gateway %j",
		async (gateway) => {
			const { stageHumanMcpConsent } = await import("./human-mcp-consent");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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

		it("denies a first token with no approved scope overlap", async () => {
			stage(["mcp:work.read"]);
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
			expect(
				await verifyHumanMcpGrant({} as never, env, request),
			).toMatchObject({ allowed: false, reason: "consent_obsolete" });
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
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
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		expect(
			await verifyHumanMcpGrant({} as never, env, {
				...input,
				supportsConsentScopeCeiling: true,
			}),
		).toMatchObject({ allowed: false, reason: "provider_unavailable" });
		expect(mocks.searchConsents).not.toHaveBeenCalled();
	});

	it("refuses a new consent that selects a cancelled or retired organization", async () => {
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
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

	it("retries a transient final read and checks whether the grant was revoked", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		mocks.finalizeMcpConsentGrant
			.mockRejectedValueOnce(new Error("D1_ERROR: database is locked"))
			.mockResolvedValueOnce(null);
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
		expect(mocks.finalizeMcpConsentGrant).toHaveBeenCalledTimes(2);
	});

	it("returns a retryable timeout when a provider read exhausts its deadline", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		vi.useFakeTimers();
		try {
			const start = Date.now();
			mocks.searchDescopeMcpServerClients.mockImplementationOnce(
				async (_env, _input, { deadline }) => {
					vi.setSystemTime(deadline);
					throw new Error("provider request timed out");
				},
			);
			const result = await verifyHumanMcpGrant({} as never, env, input);
			expect(Date.now() - start).toBe(2_000);
			expect(VerifyHumanMcpGrantResultSchema.parse(result)).toMatchObject({
				allowed: false,
				reason: "provider_timeout",
			});
			expect(mocks.finalizeMcpConsentGrant).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("ends a stalled final check within the short budget without replaying it", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		mocks.finalizeMcpConsentGrant.mockImplementationOnce(
			() => new Promise(() => {}),
		);
		vi.useFakeTimers();
		try {
			const decision = verifyHumanMcpGrant({} as never, env, input);
			await vi.advanceTimersByTimeAsync(1_250);
			expect(mocks.finalizeMcpConsentGrant).toHaveBeenCalledTimes(1);
			expect(VerifyHumanMcpGrantResultSchema.parse(await decision)).toEqual({
				allowed: false,
				reason: "grant_store_busy",
				organizations: [],
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("ends access on the next request after a Tedix revoke or switch-off despite kept facts", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		expect((await verifyHumanMcpGrant({} as never, env, input)).allowed).toBe(
			true,
		);
		mocks.getMemberByUserId.mockResolvedValue({ status: "suspended" });
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});

	it("does not share a decision across signed revisions or scopes", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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

	it("fails closed when registration rejects during the concurrent wave", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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

	it("activates an exact pending token only after provider and membership checks", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		expect(await verifyHumanMcpGrant({} as never, env, input)).toMatchObject({
			allowed: false,
		});
		expect(mocks.searchConsents).not.toHaveBeenCalled();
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
			const { stageHumanMcpConsent } = await import("./human-mcp-consent");
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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

	it("rejects a client not registered to this MCP resource", async () => {
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{
				id: "app-1",
				mcpServerId: "different-server",
				clientId: input.clientId,
				resourceUrl: input.resourceUrl,
			},
		]);
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		await expect(
			verifyHumanMcpGrant({} as never, env, input),
		).resolves.toMatchObject({ allowed: false, reason: "selection_mismatch" });
	});

	it("rejects the same unexpired token after its consent is revoked", async () => {
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: false,
				reason: "provider_consent_missing",
				organizations: [],
			},
		);
	});

	it("rejects an older two-organization token after a one-organization replacement", async () => {
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: "00000000-0000-4000-8000-000000000002",
			status: "active",
			selectedTenantIds: [tenantIds[0]],
			approvedScopes: input.tokenScopes,
		});
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		await expect(verifyHumanMcpGrant({} as never, env, input)).resolves.toEqual(
			{
				allowed: false,
				reason: "consent_obsolete",
				organizations: [],
			},
		);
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
			const { stageHumanMcpConsent } = await import("./human-mcp-consent");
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
			await import("./human-mcp-consent");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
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

	it("rejects a selected tenant lost from Descope or D1 membership", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
	it.each([
		{ mcpServerId: "other" },
		{ clientId: "other" },
		{ id: "other" },
		{ status: "pending" },
	])(
		"does not label a disabled grant from mismatched registration %j",
		async (mismatch) => {
			const { listHumanMcpAuthorizations } =
				await import("./human-mcp-sign-ins");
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
	it("disables owned revision without client registration, releasing unused provider consent", async () => {
		const { disableHumanMcpAuthorization } =
			await import("./human-mcp-sign-ins");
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
			const { stageHumanMcpConsent } = await import("./human-mcp-consent");
			const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
		const { stageHumanMcpConsent } = await import("./human-mcp-consent");
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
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
});
