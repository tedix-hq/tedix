import {
	VerifyHumanMcpGrantInputSchema,
	VerifyHumanMcpGrantResultSchema,
} from "@tedix/api-contract/schemas/mcp-grant";
import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { getManagementClient } from "@tedix/auth/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	revokeHumanMcpConsent,
	stageHumanMcpConsent,
} from "./human-mcp-consent";
import {
	clearLastGrantSnapshots,
	LAST_GRANT_SNAPSHOT_MAX_AGE_MS,
} from "./grant-snapshot-cache";
import { verifyHumanMcpGrant } from "./human-mcp-grant-verify";
import {
	disableHumanMcpAuthorization,
	listHumanMcpAuthorizations,
} from "./human-mcp-sign-ins";
import { forgetHumanMcpProviderFacts } from "./mcp-grant";
import { LAST_VERIFIED_PROVIDER_FACTS_MAX_AGE_MS } from "./provider-facts-cache";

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
		const memberships = [];
		for (const descopeTenantId of key.selectedTenantIds) {
			if (
				key.targetOrganization !== undefined &&
				descopeTenantId !== key.targetOrganization
			)
				continue;
			const organization = await mocks.getOrganizationByDescopeId(
				db,
				descopeTenantId,
			);
			if (!organization) continue;
			const member = await mocks.getMemberByUserId(
				db,
				organization.id,
				key.descopeUserId,
			);
			if (member)
				memberships.push({
					organizationId: organization.id,
					descopeTenantId,
					status: member.status,
					inboundClientPolicyJson:
						organization.metadata?.mcpInboundClientPolicy === undefined
							? null
							: JSON.stringify(organization.metadata.mcpInboundClientPolicy),
				});
		}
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
	replaceMcpConsentSelection: mocks.replaceMcpConsentSelection,
	isMcpConsentAppInUse: mocks.isMcpConsentAppInUse,
	getMcpConsentResource: mocks.getMcpConsentResource,
}));

vi.mock("@tedix/db/queries/mcp-consent-pending", () => ({
	getMcpConsentPending: mocks.getMcpConsentPending,
	stageMcpConsentPending: mocks.stageMcpConsentPending,
	promoteMcpConsentPending: mocks.promoteMcpConsentPending,
}));

vi.mock("@tedix/db/queries/mcp-inbound-client-attempts", () => ({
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
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.getMemberByUserId,
}));
vi.mock("@tedix/db/queries/member-memberships", () => ({
	getOrganizationAggregatorGateways: mocks.getOrganizationAggregatorGateways,
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: vi.fn(() => ({
		management: {
			user: { loadByUserId: mocks.loadByUserId },
			inboundApplication: {
				searchConsents: mocks.searchConsents,
				deleteConsents: mocks.deleteConsents,
			},
		},
	})),
}));

// Cases change provider answers between calls; each starts with no kept facts.
beforeEach(() => {
	forgetHumanMcpProviderFacts();
	clearLastGrantSnapshots();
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

function stageConsent(
	overrides: Partial<Parameters<typeof stageHumanMcpConsent>[3]> = {},
) {
	return stageHumanMcpConsent({} as never, env, input.descopeUserId, {
		clientId: input.clientId,
		resourceUrl: input.resourceUrl,
		selectedTenantIds: tenantIds,
		approvedScopes: input.tokenScopes,
		...overrides,
	});
}

function verifyGrant(
	request: Parameters<typeof verifyHumanMcpGrant>[2] = input,
) {
	return verifyHumanMcpGrant({} as never, env, request);
}

function providerConsent(scopes = input.tokenScopes, appId = "app-1") {
	return {
		ok: true,
		data: [{ id: input.consentId, appId, userId: input.descopeUserId, scopes }],
	};
}

function platformAdmin(tenants = tenantIds) {
	return {
		ok: true,
		data: {
			roleNames: ["platform-admin"],
			userTenants: tenants.map((tenantId) => ({ tenantId })),
		},
	};
}

const activeSelection = {
	appId: "app-1",
	revision: input.consentRevision,
	status: "active",
	selectedTenantIds: tenantIds,
	approvedScopes: input.tokenScopes,
};
function selection(overrides: Partial<typeof activeSelection> = {}) {
	return { ...activeSelection, ...overrides };
}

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

function mockMultiOrgGrant() {
	vi.resetAllMocks();
	useLatestSelectionAsOnlyGrant();
	mocks.loadDescopeMcpServer.mockResolvedValue({
		id: input.mcpServerId,
		type: "mcp",
		audienceWhitelist: [input.resourceUrl],
		approvedScopes: {
			permissionsScopes: [],
			connectionsScopes: [{ name: "mcp:apps.read" }, { name: "mcp:work.read" }],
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
	mocks.searchConsents.mockResolvedValue(providerConsent());
	mocks.getMcpConsentSelection.mockResolvedValue(selection());
}

describe("verifyHumanMcpGrant", () => {
	beforeEach(mockMultiOrgGrant);

	it.each([undefined, { slug: "" }])(
		"does not stage a multi-org selection with an unusable gateway %j",
		async (gateway) => {
			const gateways = new Map([[orgIds[0], { slug: "org-one-unified" }]]);
			if (gateway) gateways.set(orgIds[1]!, gateway);
			mocks.getOrganizationAggregatorGateways.mockResolvedValue(gateways);
			expect(await stageConsent()).toBeNull();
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
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ approvedScopes: approved }),
		);
		mocks.searchConsents.mockResolvedValue(providerConsent(approved));

		const request = {
			...input,
			clientId,
			tokenScopes: issued,
			supportsConsentScopeCeiling: true as const,
		};
		const result = await verifyGrant(request);
		expect(VerifyHumanMcpGrantResultSchema.parse(result)).toMatchObject({
			allowed: true,
			effectiveScopes: approved,
			allowedTools: null,
		});
		await verifyGrant(request);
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

			expect(
				await verifyGrant({
					...request,
					tokenScopes: input.tokenScopes,
				}),
			).toMatchObject({ allowed: false, reason: "scope_missing" });
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
			expect(mocks.searchConsents).not.toHaveBeenCalled();
		});

		it("keeps old callers strict when the issuer widens the first token", async () => {
			stage();
			mocks.searchConsents.mockResolvedValue(providerConsent(issued));
			mocks.loadByUserId.mockResolvedValue(platformAdmin());

			const { supportsConsentScopeCeiling: _support, ...oldRequest } = request;
			expect(await verifyGrant(oldRequest)).toMatchObject({
				allowed: false,
				reason: "selection_mismatch",
			});
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});

		const finalMismatches = {
			final_scopes: { approvedScopes: issued },
			final_revision: { revision: "other-revision" },
			final_organizations: { selectedTenantIds: [tenantIds[0]] },
			final_app: { appId: "other-app" },
		};
		it.each([
			["revision", "selection_mismatch"],
			["organizations", "selection_mismatch"],
			["app", "selection_mismatch"],
			["expired", "consent_obsolete"],
			["membership", "membership_missing"],
			["consent", "provider_consent_missing"],
			["cas", "consent_obsolete"],
			["revoke", "consent_obsolete"],
			["final_scopes", "selection_mismatch"],
			["final_revision", "selection_mismatch"],
			["final_organizations", "selection_mismatch"],
			["final_app", "selection_mismatch"],
		])(
			"retains the %s fence for a widened first token",
			async (failure, reason) => {
				const candidate = stage();
				if (failure === "revision" || failure === "organizations") {
					if (failure === "revision") candidate.revision = "other-revision";
					else candidate.selectedTenantIds = [tenantIds[0]!];
					// Let the provider accept the wider token so the ledger must reject it.
					mocks.searchConsents.mockResolvedValue(providerConsent(issued));
					mocks.loadByUserId.mockResolvedValue(platformAdmin());
				}
				if (failure === "app") candidate.appId = "other-app";
				if (failure === "expired")
					candidate.expiresAt = "2000-01-01T00:00:00.000Z";
				if (failure === "membership")
					mocks.getMemberByUserId.mockResolvedValue({ status: "inactive" });
				if (failure === "consent")
					mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
				const mismatch =
					finalMismatches[failure as keyof typeof finalMismatches];
				if (failure === "cas")
					mocks.promoteMcpConsentPending.mockResolvedValue(false);
				if (failure === "revoke" || mismatch)
					mocks.promoteMcpConsentPending.mockImplementation(
						async (_db, promoted) => {
							mocks.getMcpConsentGrant.mockResolvedValue(
								mismatch ? { ...promoted, ...mismatch } : null,
							);
							return true;
						},
					);

				expect(await verifyGrant(request)).toMatchObject({
					allowed: false,
					reason,
				});
				expect(mocks.promoteMcpConsentPending).toHaveBeenCalledTimes(
					failure === "cas" || failure === "revoke" || mismatch ? 1 : 0,
				);
			},
		);

		it("denies when pending approval expires during live provider checks", async () => {
			const candidate = stage();
			mocks.loadByUserId.mockImplementation(async () => {
				candidate.expiresAt = "2000-01-01T00:00:00.000Z";
				return {
					ok: true,
					data: { userTenants: tenantIds.map((tenantId) => ({ tenantId })) },
				};
			});

			expect(await verifyGrant(request)).toMatchObject({
				allowed: false,
				reason: "consent_obsolete",
			});
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});
	});

	it.each(["revision", "organizations", "app"])(
		"does not bypass the %s fence when enforcing a scope ceiling",
		async (failure) => {
			if (failure === "app") {
				const selection = await mocks.getMcpConsentSelection();
				mocks.getMcpConsentSelection.mockResolvedValue({
					...selection,
					appId: "wrong-app",
				});
			}

			expect(
				await verifyGrant({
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
					failure === "revision" ? "consent_obsolete" : "selection_mismatch",
			});
		},
	);

	it("fails closed when the active ceiling cannot be read", async () => {
		mocks.getMcpConsentGrant.mockRejectedValue(new Error("ledger unavailable"));

		expect(
			await verifyGrant({
				...input,
				supportsConsentScopeCeiling: true,
			}),
		).toMatchObject({ allowed: false, reason: "provider_unavailable" });
		expect(mocks.searchConsents).not.toHaveBeenCalled();
	});

	it("refuses a new consent that selects a cancelled or retired organization", async () => {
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
			expect(await stageConsent()).toBeNull();
		}
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
	});

	it("retries a transient final read and checks whether the grant was revoked", async () => {
		mocks.finalizeMcpConsentGrant
			.mockRejectedValueOnce(new Error("D1_ERROR: database is locked"))
			.mockResolvedValueOnce(null);
		await expect(verifyGrant()).resolves.toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
		expect(mocks.finalizeMcpConsentGrant).toHaveBeenCalledTimes(2);
	});

	it("returns a retryable timeout when a provider read exhausts its deadline", async () => {
		vi.useFakeTimers();
		try {
			const start = Date.now();
			mocks.searchDescopeMcpServerClients.mockImplementationOnce(
				async (_env, _input, { deadline }) => {
					vi.setSystemTime(deadline);
					throw new Error("provider request timed out");
				},
			);
			const result = await verifyGrant();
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

	it("serves the last verified provider facts while the provider times out, within a bounded age", async () => {
		vi.useFakeTimers();
		try {
			const timeOut = () =>
				mocks.searchDescopeMcpServerClients.mockImplementationOnce(
					async (_env, _input, { deadline }) => {
						vi.setSystemTime(deadline);
						throw new Error("provider request timed out");
					},
				);
			expect((await verifyGrant()).allowed).toBe(true);
			// Past the 30-second reuse window, a stalled provider is not a refusal.
			vi.advanceTimersByTime(60_000);
			timeOut();
			expect(await verifyGrant()).toMatchObject({ allowed: true });
			// A Tedix revoke forgets the kept facts at once.
			forgetHumanMcpProviderFacts({ descopeUserId: input.descopeUserId });
			timeOut();
			expect(await verifyGrant()).toMatchObject({
				allowed: false,
				reason: "provider_timeout",
			});
			// Past the bounded age, the timeout is a refusal again.
			expect((await verifyGrant()).allowed).toBe(true);
			vi.advanceTimersByTime(LAST_VERIFIED_PROVIDER_FACTS_MAX_AGE_MS + 1);
			timeOut();
			expect(await verifyGrant()).toMatchObject({
				allowed: false,
				reason: "provider_timeout",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("cuts each provider attempt short so a stalled read is sent again", async () => {
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		await verifyHumanMcpGrant({} as never, env, input);
		const attempt = { timeoutMs: 700, minAttemptMs: 500 };
		expect(mocks.searchDescopeMcpServerClients).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining(attempt),
		);
		expect(mocks.loadDescopeMcpServer).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining(attempt),
		);
	});

	it("serves the grant this request already read when the final check stalls", async () => {
		mocks.finalizeMcpConsentGrant.mockImplementationOnce(
			() => new Promise(() => {}),
		);
		vi.useFakeTimers();
		try {
			const decision = verifyGrant();
			await vi.advanceTimersByTimeAsync(1_250);
			expect(mocks.finalizeMcpConsentGrant).toHaveBeenCalledTimes(1);
			expect(await decision).toMatchObject({ allowed: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it("serves the last allowed snapshot only while the ledger read times out", async () => {
		const stall = () =>
			mocks.getMcpConsentGrant.mockImplementationOnce(
				() => new Promise(() => {}),
			);
		vi.useFakeTimers();
		try {
			const timedOut = async (ms: number) => {
				stall();
				const decision = verifyGrant();
				await vi.advanceTimersByTimeAsync(ms);
				return decision;
			};
			expect((await verifyGrant()).allowed).toBe(true);
			expect(await timedOut(750)).toMatchObject({ allowed: true });
			mocks.finalizeMcpConsentGrant.mockResolvedValueOnce(null);
			expect(await timedOut(750)).toMatchObject({
				allowed: false,
				reason: "provider_unavailable",
			});
			// Past the bounded age, the timeout is a refusal again.
			vi.advanceTimersByTime(LAST_GRANT_SNAPSHOT_MAX_AGE_MS + 1);
			expect(await timedOut(5_000)).toMatchObject({
				allowed: false,
				reason: "provider_unavailable",
			});
			// A fresh read that ends access drops the kept snapshot.
			expect((await verifyGrant()).allowed).toBe(true);
			mocks.getMcpConsentSelection.mockResolvedValue(
				selection({ status: "revoked" }),
			);
			expect((await verifyGrant()).allowed).toBe(false);
			expect(await timedOut(5_000)).toMatchObject({
				allowed: false,
				reason: "provider_unavailable",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("ends access on the next request after a Tedix revoke or switch-off despite kept facts", async () => {
		expect((await verifyGrant()).allowed).toBe(true);
		mocks.getMcpConsentSelection.mockResolvedValue({
			appId: "app-1",
			revision: input.consentRevision,
			status: "revoked",
			selectedTenantIds: [],
			approvedScopes: [],
		});
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(1);
	});

	it("ends access on the next request after membership removal despite kept facts", async () => {
		expect((await verifyGrant()).allowed).toBe(true);
		mocks.getMemberByUserId.mockResolvedValue({ status: "suspended" });
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});

	it("does not share a decision across signed revisions or scopes", async () => {
		const results = await Promise.all([
			verifyGrant(),
			verifyGrant({
				...input,
				consentRevision: "other",
			}),
			verifyGrant({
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

	const pending = {
		appId: "app-1",
		revision: input.consentRevision,
		expectedActiveRevision: "old",
		selectedTenantIds: tenantIds,
		approvedScopes: input.tokenScopes,
		expiresAt: "2999-01-01T00:00:00.000Z",
	};
	it("ends a final check of a new approval that stalls twice as busy", async () => {
		mocks.getMcpConsentSelection.mockResolvedValueOnce({
			revision: "old",
			status: "active",
		});
		mocks.getMcpConsentPending.mockResolvedValue(pending);
		mocks.promoteMcpConsentPending.mockResolvedValue(true);
		mocks.finalizeMcpConsentGrant
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockImplementationOnce(() => new Promise(() => {}));
		vi.useFakeTimers();
		try {
			const decision = verifyGrant();
			await vi.advanceTimersByTimeAsync(2_500);
			expect(mocks.finalizeMcpConsentGrant).toHaveBeenCalledTimes(2);
			expect(VerifyHumanMcpGrantResultSchema.parse(await decision)).toEqual({
				allowed: false,
				reason: "grant_store_busy",
				organizations: [],
			});
		} finally {
			vi.useRealTimers();
		}
	});
	it("looks once more when the final check of a new approval stalls", async () => {
		mocks.getMcpConsentSelection.mockResolvedValueOnce({
			revision: "old",
			status: "active",
		});
		mocks.getMcpConsentPending.mockResolvedValue(pending);
		mocks.promoteMcpConsentPending.mockResolvedValue(true);
		mocks.finalizeMcpConsentGrant.mockImplementationOnce(
			() => new Promise(() => {}),
		);
		vi.useFakeTimers();
		try {
			const decision = verifyGrant();
			await vi.advanceTimersByTimeAsync(1_250);
			expect(mocks.finalizeMcpConsentGrant).toHaveBeenCalledTimes(2);
			expect(await decision).toMatchObject({ allowed: true });
		} finally {
			vi.useRealTimers();
		}
	});
	it("activates an exact pending token only after provider and membership checks", async () => {
		mocks.getMcpConsentSelection.mockResolvedValueOnce({
			revision: "old",
			status: "active",
		});
		mocks.getMcpConsentPending.mockResolvedValue(pending);
		mocks.promoteMcpConsentPending.mockResolvedValue(true);
		expect(await verifyGrant()).toMatchObject({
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

	it("does not promote an exact token when provider consent cannot be read", async () => {
		mocks.getMcpConsentGrant.mockResolvedValue(null);
		mocks.getMcpConsentPending.mockResolvedValue(pending);
		mocks.searchConsents.mockResolvedValue({ ok: false });
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
	});

	it("does not promote an exact token when no gateway is routable", async () => {
		mocks.getMcpConsentGrant.mockResolvedValue(null);
		mocks.getMcpConsentPending.mockResolvedValue(pending);
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
		expect(await verifyGrant()).toMatchObject({ allowed: false });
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

		expect(
			await stageConsent({ selectedTenantIds: [tenantIds[1]!] }),
		).toBeNull();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ selectedTenantIds: [tenantIds[0]] }),
		);
		expect(
			await verifyGrant({
				...input,
				selectedTenantIds: [tenantIds[0]!],
			}),
		).toMatchObject({
			allowed: true,
			organizations: [{ organizationId: orgIds[0], gatewaySlug: "org-one" }],
		});
	});
	it("rejects a resource whose configured resource id differs from the edge", async () => {
		mocks.getMcpConsentResource.mockResolvedValue({
			metadata: {
				mcpConfig: { multiOrgConsent: true, descopeResourceId: "other" },
			},
		});

		expect(await verifyGrant()).toMatchObject({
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

			expect(await stageConsent()).toBeNull();
			expect(await verifyGrant()).toMatchObject({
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

		await expect(stageConsent()).rejects.toThrow(
			"Provider resource unavailable",
		);
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
	});

	it("returns only the two explicitly selected, active organization gateways", async () => {
		await expect(verifyGrant()).resolves.toEqual({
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
		});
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
		const scopes = ["mcp:apps.write"];
		const server = await mocks.loadDescopeMcpServer();
		server.approvedScopes.connectionsScopes.push({ name: scopes[0] });
		const resource = await mocks.getMcpConsentResource();
		resource.metadata.mcpConfig.protectedResourceMetadata.scopes_supported.push(
			scopes[0],
		);
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ approvedScopes: scopes }),
		);
		mocks.searchConsents.mockResolvedValue(providerConsent(scopes));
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
			expect((await stageConsent({ approvedScopes: scopes })) !== null).toBe(
				allowed,
			);
			expect(await verifyGrant(grant)).toMatchObject(
				allowed
					? { allowed: true }
					: { allowed: false, reason: "client_not_allowed" },
			);
		}
	});

	it("applies each selected organization's inbound client policy at consent and on every grant check", async () => {
		const withPolicy = (policy: unknown) =>
			mocks.getOrganizationByDescopeId.mockImplementation(
				async (_db: unknown, tenantId: string) => ({
					id: orgIds[tenantIds.indexOf(tenantId)],
					descopeTenantId: tenantId,
					metadata:
						tenantId === tenantIds[1] ? { mcpInboundClientPolicy: policy } : {},
				}),
			);
		const entry = {
			mcpServerId: input.mcpServerId,
			clientId: input.clientId,
			expiresAt: "2999-01-01T00:00:00.000Z",
		};
		const cases = [
			["audit with no entries", { mode: "audit", entries: [] }, true],
			[
				"enforce with a matching client",
				{ mode: "enforce", entries: [entry] },
				true,
			],
			["enforce with no entries", { mode: "enforce", entries: [] }, false],
			[
				"enforce listing a client that differs only by case",
				{
					mode: "enforce",
					entries: [{ ...entry, clientId: input.clientId.toUpperCase() }],
				},
				false,
			],
			["a malformed stored policy", { mode: "enforce" }, false],
			["an unknown mode", { mode: "off", entries: [] }, false],
		] as const;
		for (const [label, policy, allowed] of cases) {
			withPolicy(policy);
			mocks.stageMcpConsentPending.mockClear();
			const revision = await stageConsent();
			expect(revision === null, label).toBe(!allowed);
			expect(mocks.stageMcpConsentPending.mock.calls.length, label).toBe(
				allowed ? 1 : 0,
			);
			const decision = await verifyGrant();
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

		await expect(verifyGrant()).resolves.toMatchObject({
			allowed: false,
			reason: "client_not_registered",
		});
	});

	it("rejects a consent issued to another client", async () => {
		mocks.searchConsents.mockResolvedValue(
			providerConsent(input.tokenScopes, "different-app"),
		);

		await expect(verifyGrant()).resolves.toMatchObject({
			allowed: false,
			reason: "selection_mismatch",
		});
	});

	it("rejects the same unexpired token after its consent is revoked", async () => {
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });

		await expect(verifyGrant()).resolves.toEqual({
			allowed: false,
			reason: "provider_consent_missing",
			organizations: [],
		});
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
		mocks.searchConsents.mockResolvedValue(
			providerConsent(["mcp:apps.read", "mcp:work.read"]),
		);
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

		const allowed = await verifyGrant(resignIn);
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
		mocks.searchConsents.mockResolvedValueOnce(
			providerConsent(input.tokenScopes, "app-2"),
		);
		await expect(verifyGrant(resignIn)).resolves.toMatchObject({
			allowed: false,
			reason: "selection_mismatch",
		});
		// An ended or expired sign-in is never inherited. Its unused provider
		// consent is deleted, so the client's next sign-in shows the consent screen.
		mocks.listMcpConsentGrants.mockResolvedValue([]);
		mocks.searchConsents.mockResolvedValueOnce(
			providerConsent(["mcp:apps.read"]),
		);
		mocks.isMcpConsentAppInUse.mockResolvedValue(false);
		await expect(verifyGrant(resignIn)).resolves.toMatchObject({
			allowed: false,
			reason: "provider_consent_missing",
		});
		expect(mocks.deleteConsents).toHaveBeenCalledExactlyOnceWith({
			appId: "app-1",
			userIds: [input.descopeUserId],
		});
		// A consent still used by another sign-in is kept and the token refused
		// without asking the client to sign in again.
		mocks.isMcpConsentAppInUse.mockResolvedValue(true);
		await expect(verifyGrant(resignIn)).resolves.toMatchObject({
			allowed: false,
			reason: "grant_missing",
		});
		expect(mocks.deleteConsents).toHaveBeenCalledOnce();
		mocks.deleteConsents.mockClear();
		// An unreadable ledger is a retry, not a refusal.
		mocks.listMcpConsentGrants.mockRejectedValue(new Error("D1 down"));
		await expect(verifyGrant(resignIn)).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
		expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
	});

	it.each(["invited", "pending", "inactive"])(
		"does not stage consent for a %s member, even with provider tenant membership",
		async (status) => {
			mocks.getMemberByUserId.mockResolvedValue({ status });
			await expect(stageConsent()).resolves.toBeNull();
			expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
			expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		},
	);

	it("stages only a verified client's exact member organizations and scopes, then revokes them", async () => {
		const revision = await stageConsent({
			approvedScopes: ["mcp:work.read", "mcp:apps.read"],
		});
		expect(revision).toMatch(/^[0-9a-f-]{36}$/);
		expect(mocks.stageMcpConsentPending).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				descopeUserId: input.descopeUserId,
				mcpServerId: input.mcpServerId,
				clientId: input.clientId,
				appId: "app-1",
				revision,
				expectedActiveRevision: input.consentRevision,
				selectedTenantIds: tenantIds,
				approvedScopes: ["mcp:apps.read", "mcp:work.read"],
			}),
		);
		expect(mocks.searchConsents).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		expect(await verifyGrant()).toMatchObject({
			allowed: true,
		});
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

	it("does not stage an inbound app absent from the resource's verified client inventory", async () => {
		mocks.searchDescopeMcpServerClients.mockResolvedValue([]);

		await expect(
			stageConsent({
				clientId: "TPAunregistered",
			}),
		).resolves.toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
	});

	it("does not stage for forged membership", async () => {
		expect(await stageConsent({ selectedTenantIds: ["nonmember"] })).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
	});

	it("rejects a selected tenant lost from Descope membership", async () => {
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { userTenants: [{ tenantId: tenantIds[0] }] },
		});
		await expect(verifyGrant()).resolves.toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});

	it("rejects scope expansion and provider failure", async () => {
		await expect(
			verifyGrant({
				...input,
				tokenScopes: ["mcp:apps.read", "mcp:apps.write"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "scope_missing" });
		mocks.searchConsents.mockRejectedValue(new Error("Descope unavailable"));
		await expect(verifyGrant()).resolves.toEqual({
			allowed: false,
			reason: "provider_unavailable",
			organizations: [],
		});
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
	it("shares Descope searches by key and evaluates consent scopes per row", async () => {
		mocks.listMcpConsentSelections.mockResolvedValue([
			row,
			{ ...row, revision: "second", approvedScopes: ["mcp:apps.write"] },
			{ ...row, mcpServerId: "server-2" },
			{ ...row, clientId: "client-2", appId: "app-2" },
			{ ...row, clientId: "next-page", appId: "next-page" },
		]);
		mocks.searchConsents.mockResolvedValue({
			ok: true,
			data: [
				{
					appId: row.appId,
					userId: row.descopeUserId,
					scopes: row.approvedScopes,
				},
			],
		});

		const page = await listHumanMcpAuthorizations({} as never, env, "user-1", {
			limit: 4,
			offset: 0,
		});

		expect(page.hasMore).toBe(true);
		expect(page.items.map((item) => item.providerStatus)).toEqual([
			"present",
			"missing",
			"missing",
			"missing",
		]);
		expect(mocks.searchDescopeMcpServerClients.mock.calls).toEqual([
			[env, { mcpServerId: "server-1", clientId: "client-1" }],
			[env, { mcpServerId: "server-2", clientId: "client-1" }],
			[env, { mcpServerId: "server-1", clientId: "client-2" }],
		]);
		expect(mocks.searchConsents.mock.calls).toEqual([
			[{ appId: "app-1", userId: "user-1" }],
			[{ appId: "app-2", userId: "user-1" }],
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
		mockMultiOrgGrant();
		mocks.loadDescopeMcpServer.mockResolvedValue({
			id: input.mcpServerId,
			type: "mcp",
			audienceWhitelist: [input.resourceUrl],
			approvedScopes: {
				permissionsScopes: [{ name: "platform:admin" }],
				connectionsScopes: [{ name: "mcp:apps.read" }],
			},
		});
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
		mocks.searchConsents.mockResolvedValue(providerConsent(["platform:admin"]));
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ approvedScopes: ["platform:admin"] }),
		);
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

			await expect(
				stageConsent({ approvedScopes: ["platform:admin"] }),
			).resolves.toBeNull();
			await expect(
				verifyGrant({
					...input,
					tokenScopes: ["platform:admin"],
				}),
			).resolves.toMatchObject({ allowed: false, reason: "scope_missing" });
			expect(mocks.deleteConsents).not.toHaveBeenCalled();
		},
	);
	it("does not let platform authority bypass selected organization membership or revision fences", async () => {
		mocks.loadByUserId.mockResolvedValue(platformAdmin([tenantIds[0]!]));

		await expect(
			stageConsent({ approvedScopes: ["platform:admin"] }),
		).resolves.toBeNull();
		await expect(
			verifyGrant({
				...input,
				tokenScopes: ["platform:admin"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "membership_missing" });
		mocks.loadByUserId.mockResolvedValue(platformAdmin());
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ revision: "different", approvedScopes: ["platform:admin"] }),
		);
		await expect(
			verifyGrant({
				...input,
				tokenScopes: ["platform:admin"],
			}),
		).resolves.toMatchObject({ allowed: false, reason: "consent_obsolete" });
	});
	it("uses the last verified snapshot and overlaps the live platform role read when the snapshot stalls", async () => {
		vi.useFakeTimers();
		try {
			const request = { ...input, tokenScopes: ["platform:admin"] };
			mocks.loadByUserId.mockResolvedValueOnce(platformAdmin());
			expect((await verifyGrant(request)).allowed).toBe(true);

			mocks.getMcpConsentGrant.mockImplementationOnce(
				() => new Promise(() => {}),
			);
			mocks.loadByUserId.mockImplementationOnce(async () => {
				await new Promise((resolve) => setTimeout(resolve, 1_800));
				return platformAdmin();
			});
			const start = Date.now();
			const decision = verifyGrant(request);
			await vi.runAllTimersAsync();
			expect(await decision).toMatchObject({ allowed: true, reason: "active" });
			expect(Date.now() - start).toBe(1_800);
			expect(mocks.loadByUserId).toHaveBeenCalledTimes(2);
			expect(mocks.finalizeMcpConsentGrant).toHaveBeenLastCalledWith(
				expect.anything(),
				expect.objectContaining({ revision: input.consentRevision }),
				false,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rereads only the user's role on later requests and ends access once it is removed", async () => {
		const platformAdmin = {
			ok: true,
			data: {
				roleNames: ["platform-admin"],
				userTenants: tenantIds.map((tenantId) => ({ tenantId })),
			},
		};
		mocks.loadByUserId.mockResolvedValue(platformAdmin);
		const { verifyHumanMcpGrant } = await import("./human-mcp-grant-verify");
		const request = { ...input, tokenScopes: ["platform:admin"] };
		await expect(
			verifyHumanMcpGrant({} as never, env, request),
		).resolves.toMatchObject({ allowed: true });
		await expect(
			verifyHumanMcpGrant({} as never, env, request),
		).resolves.toMatchObject({ allowed: true });
		// The live role read must be able to recover from a stalled first copy.
		expect(getManagementClient).toHaveBeenLastCalledWith(expect.anything(), {
			deadline: expect.any(Number),
			idempotent: true,
			timeoutMs: 700,
			minAttemptMs: 500,
		});
		expect(mocks.loadByUserId).toHaveBeenCalledTimes(2);
		expect(mocks.searchConsents).toHaveBeenCalledTimes(1);
		expect(mocks.searchDescopeMcpServerClients).toHaveBeenCalledTimes(1);
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { ...platformAdmin.data, roleNames: [] },
		});
		await expect(
			verifyHumanMcpGrant({} as never, env, request),
		).resolves.toMatchObject({ allowed: false, reason: "scope_missing" });
		mocks.loadByUserId.mockResolvedValue({ ok: false });
		await expect(
			verifyHumanMcpGrant({} as never, env, request),
		).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
	});
});
