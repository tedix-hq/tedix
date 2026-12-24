import {
	VerifyHumanMcpGrantInputSchema,
	VerifyHumanMcpGrantResultSchema,
} from "@tedix/api-contract/schemas/mcp-grant";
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

vi.mock("@tedix/db/queries/analytics-audit/activity", () => ({
	listAnalyticsAuditActivityWindow: mocks.listAnalyticsAuditActivityWindow,
}));

vi.mock("@tedix/db/queries/mcp-consent/selections", () => ({
	listMcpConsentSelections: mocks.listMcpConsentSelections,
	disableMcpConsentSelection: mocks.disableMcpConsentSelection,
	getMcpConsentSelection: mocks.getMcpConsentSelection,
	replaceMcpConsentSelection: mocks.replaceMcpConsentSelection,
}));

vi.mock("@tedix/db/queries/mcp-consent/grants", () => ({
	listMcpConsentGrants: mocks.listMcpConsentGrants,
	getMcpConsentGrant: mocks.getMcpConsentGrant,
	finalizeMcpConsentGrant: mocks.finalizeMcpConsentGrant,
	isMcpConsentAppInUse: mocks.isMcpConsentAppInUse,
}));

vi.mock("@tedix/db/queries/mcp-consent/verification", () => ({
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
			resourceOwner: { resourceUrl: input.resourceUrl, resourceUrlOwners: 1 },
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
	allowDescopeClientPartialScopes: mocks.allowDescopeClientPartialScopes,
}));
vi.mock("@tedix/auth/aih-mcp-server", () => ({
	loadDescopeMcpServer: mocks.loadDescopeMcpServer,
}));

vi.mock("@tedix/db/queries/organizations/records", () => ({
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
const nextRevision = "00000000-0000-4000-8000-000000000002";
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

const pending = {
	appId: activeSelection.appId,
	revision: input.consentRevision,
	expectedActiveRevision: "old",
	selectedTenantIds: tenantIds,
	approvedScopes: input.tokenScopes,
	expiresAt: "2999-01-01T00:00:00.000Z",
};

function seedPendingGrant(overrides: Partial<typeof pending> = {}) {
	mocks.getMcpConsentGrant.mockResolvedValue(null);
	mocks.getMcpConsentPending.mockResolvedValue({ ...pending, ...overrides });
	mocks.promoteMcpConsentPending.mockImplementation(async (_db, promoted) => {
		mocks.getMcpConsentGrant.mockResolvedValue(promoted);
		return true;
	});
}

const verifiedClient = {
	id: "app-1",
	mcpServerId: input.mcpServerId,
	clientId: input.clientId,
	resourceUrl: input.resourceUrl,
	status: "verified",
};

const providerServer = {
	id: input.mcpServerId,
	type: "mcp",
	audienceWhitelist: [input.resourceUrl],
	approvedScopes: {
		connectionsScopes: [{ name: "mcp:apps.read" }, { name: "mcp:work.read" }],
	},
};

function mockOrganizationMetadata(
	metadata: (tenantId: string) => Record<string, unknown>,
) {
	mocks.getOrganizationByDescopeId.mockImplementation(
		async (_db: unknown, tenantId: string) => ({
			id: orgIds[tenantIds.indexOf(tenantId)],
			descopeTenantId: tenantId,
			metadata: metadata(tenantId),
		}),
	);
}

function inboundException(mode: "audit" | "enforce", expiresAt: string) {
	return {
		mcpInboundClientPolicy: {
			mode,
			entries: [
				{ mcpServerId: input.mcpServerId, clientId: input.clientId, expiresAt },
			],
		},
	};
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
	mocks.loadDescopeMcpServer.mockResolvedValue(providerServer);
	mocks.deleteConsents.mockResolvedValue({ ok: true });
	mocks.getMcpConsentPending.mockResolvedValue(null);
	mockOrganizationMetadata(() => ({}));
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
	mocks.searchDescopeMcpServerClients.mockResolvedValue([verifiedClient]);
	const resource = {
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
	};
	mocks.getMcpConsentResource.mockImplementation(async (_db, key) =>
		key?.resourceUrl && key.resourceUrl !== input.resourceUrl ? null : resource,
	);
	mocks.searchConsents.mockResolvedValue(providerConsent());
	mocks.getMcpConsentSelection.mockResolvedValue(selection());
}

describe("verifyHumanMcpGrant", () => {
	beforeEach(mockMultiOrgGrant);

	it("requires fresh provider consent for inference even after a successful check", async () => {
		const check = () =>
			verifyHumanMcpGrant({} as never, env, input, {
				liveResourceUrl: input.resourceUrl,
			});
		expect((await check()).allowed).toBe(true);
		mocks.searchConsents.mockResolvedValue({ ok: true, data: [] });
		expect(await check()).toMatchObject({
			allowed: false,
			reason: "provider_consent_missing",
		});
	});

	it("does not stage a multi-org selection if one organization has no gateway", async () => {
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([[orgIds[0], { slug: "org-one-unified" }]]),
		);
		expect(await stageConsent()).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
		expect(mocks.allowDescopeClientPartialScopes).not.toHaveBeenCalled();
	});

	describe("consent scope ceilings", () => {
		const issued = ["mcp:apps.read", "mcp:work.read", "platform:admin"];
		const request = {
			...input,
			clientId: "https://assistant.example/oauth-client.json",
			tokenScopes: issued,
			supportsConsentScopeCeiling: true as const,
		};
		beforeEach(() => {
			mocks.searchDescopeMcpServerClients.mockResolvedValue([
				{ ...verifiedClient, clientId: request.clientId },
			]);
			mocks.loadDescopeMcpServer.mockResolvedValue({
				...providerServer,
				approvedScopes: {
					...providerServer.approvedScopes,
					permissionsScopes: [{ name: "platform:admin" }],
				},
			});
		});

		it("caps a widened refresh JWT at its installation's approved scopes", async () => {
			const result = await verifyGrant(request);
			expect(VerifyHumanMcpGrantResultSchema.parse(result)).toMatchObject({
				allowed: true,
				effectiveScopes: ["mcp:apps.read"],
			});
		});

		it("denies a first token with no approved scope overlap", async () => {
			seedPendingGrant({ approvedScopes: ["mcp:work.read"] });

			expect(
				await verifyGrant({
					...request,
					tokenScopes: input.tokenScopes,
				}),
			).toMatchObject({ allowed: false, reason: "scope_missing" });
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});

		it("keeps old callers strict when the issuer widens the first token", async () => {
			seedPendingGrant();
			mocks.searchConsents.mockResolvedValue(providerConsent(issued));
			mocks.loadByUserId.mockResolvedValue(platformAdmin());

			const { supportsConsentScopeCeiling: _support, ...oldRequest } = request;
			expect(await verifyGrant(oldRequest)).toMatchObject({
				allowed: false,
				reason: "selection_mismatch",
			});
			expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
		});

		it.each([
			{ revision: "other-revision" },
			{ selectedTenantIds: [tenantIds[0]!] },
			{ appId: "other-app" },
		])(
			"does not promote an approval with a different identity %j",
			async (mismatch) => {
				seedPendingGrant(mismatch);
				// Allow the full token at the provider so the ledger must reject it.
				mocks.searchConsents.mockResolvedValue(providerConsent(issued));
				mocks.loadByUserId.mockResolvedValue(platformAdmin());
				expect(await verifyGrant(request)).toMatchObject({
					allowed: false,
					reason: "selection_mismatch",
				});
				expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
			},
		);

		it.each([
			{ approvedScopes: issued },
			{ revision: "other-revision" },
			{ selectedTenantIds: [tenantIds[0]!] },
			{ appId: "other-app" },
		])("denies a different grant after promotion %j", async (mismatch) => {
			seedPendingGrant();
			mocks.finalizeMcpConsentGrant.mockResolvedValue({
				...pending,
				...mismatch,
			});
			expect(await verifyGrant(request)).toMatchObject({
				allowed: false,
				reason: "selection_mismatch",
			});
		});

		it("denies when pending approval expires during live provider checks", async () => {
			vi.useFakeTimers();
			try {
				const expiresAt = new Date(Date.now() + 1_000);
				seedPendingGrant({ expiresAt: expiresAt.toISOString() });
				mocks.loadByUserId.mockImplementation(async () => {
					vi.setSystemTime(expiresAt);
					return platformAdmin();
				});
				expect(await verifyGrant(request)).toMatchObject({
					allowed: false,
					reason: "consent_obsolete",
				});
				expect(mocks.promoteMcpConsentPending).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	it.each([
		{ change: { consentRevision: nextRevision }, reason: "consent_obsolete" },
		{
			change: { selectedTenantIds: [tenantIds[0]!] },
			reason: "selection_mismatch",
		},
	])(
		"rejects a changed signed selection with a scope ceiling: $change",
		async ({ change, reason }) => {
			expect(
				await verifyGrant({
					...input,
					...change,
					supportsConsentScopeCeiling: true,
				}),
			).toMatchObject({ allowed: false, reason });
		},
	);

	it("enforces the active grant's app binding with a scope ceiling", async () => {
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ appId: "wrong-app" }),
		);
		expect(
			await verifyGrant({ ...input, supportsConsentScopeCeiling: true }),
		).toMatchObject({ allowed: false, reason: "selection_mismatch" });
	});

	it("fails closed when the active ceiling cannot be read", async () => {
		mocks.getMcpConsentGrant.mockRejectedValue(new Error("ledger unavailable"));

		expect(
			await verifyGrant({
				...input,
				supportsConsentScopeCeiling: true,
			}),
		).toMatchObject({ allowed: false, reason: "provider_unavailable" });
	});

	it("refuses a new consent that selects a cancelled or retired organization", async () => {
		for (const lifecycle of [
			{ cancelledAt: "2026-10-22T10:47:19.000Z" },
			{ retiredAt: "2026-10-22T10:47:19.000Z" },
		]) {
			mockOrganizationMetadata((tenantId) =>
				tenantId === tenantIds[1] ? lifecycle : {},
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

	it("serves the grant this request already read when the final check stalls", async () => {
		mocks.finalizeMcpConsentGrant
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockResolvedValueOnce(null);
		vi.useFakeTimers();
		try {
			const decision = verifyGrant();
			await vi.advanceTimersByTimeAsync(1_250);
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
			expect(await verifyGrant()).toMatchObject({
				allowed: false,
				reason: "consent_obsolete",
			});
			expect(await timedOut(5_000)).toMatchObject({
				allowed: false,
				reason: "provider_unavailable",
			});
		} finally {
			vi.useRealTimers();
		}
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
	});

	it.each([
		{ outcome: "allows on retry", stalls: 1, allowed: true, reason: "active" },
		{
			outcome: "reports busy",
			stalls: 2,
			allowed: false,
			reason: "grant_store_busy",
		},
	])(
		"$outcome when a new grant's final read stalls $stalls time(s)",
		async ({ stalls, allowed, reason }) => {
			seedPendingGrant();
			for (let attempt = 0; attempt < stalls; attempt++) {
				mocks.finalizeMcpConsentGrant.mockImplementationOnce(
					() => new Promise(() => {}),
				);
			}
			vi.useFakeTimers();
			try {
				const decision = verifyGrant();
				await vi.runAllTimersAsync();
				expect(await decision).toMatchObject({ allowed, reason });
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("activates an exact pending token against the previously approved revision", async () => {
		seedPendingGrant();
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
	});

	it("denies a pending token if no active grant exists after promotion", async () => {
		seedPendingGrant();
		mocks.finalizeMcpConsentGrant.mockResolvedValue(null);
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "consent_obsolete",
		});
	});

	it.each([
		[
			"provider outage",
			() => mocks.searchConsents.mockResolvedValue({ ok: false }),
			"provider_unavailable",
		],
		[
			"provider revocation",
			() => mocks.searchConsents.mockResolvedValue({ ok: true, data: [] }),
			"provider_consent_missing",
		],
		[
			"membership suspension",
			() => mocks.getMemberByUserId.mockResolvedValue({ status: "suspended" }),
			"membership_missing",
		],
		[
			"no routable gateway",
			() =>
				mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map()),
			"membership_missing",
		],
	] as const)(
		"does not promote a pending grant with %s",
		async (_label, arrange, reason) => {
			seedPendingGrant();
			arrange();
			expect(await verifyGrant()).toMatchObject({ allowed: false, reason });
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

		expect(
			await stageConsent({ selectedTenantIds: [tenantIds[1]!] }),
		).toBeNull();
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
	});
	it("asks the provider while a cold ledger read is still pending", async () => {
		const resource = mocks.getMcpConsentResource.getMockImplementation();
		let release!: () => void;
		const ledgerHeld = new Promise<void>((resolve) => (release = resolve));
		mocks.getMcpConsentResource.mockImplementationOnce(async (...args) => {
			await ledgerHeld;
			return resource?.(...args);
		});
		const decision = verifyGrant();
		await vi.waitFor(() => expect(mocks.loadByUserId).toHaveBeenCalled());
		expect(mocks.searchConsents).toHaveBeenCalled();
		release();
		expect(await decision).toMatchObject({ allowed: true });
	});
	it.each([
		{
			label: "missing requested scope",
			overrides: {
				approvedScopes: { connectionsScopes: [{ name: "mcp:work.read" }] },
			},
		},
		{ label: "wrong resource id", overrides: { id: "wrong" } },
		{
			label: "wrong audience",
			overrides: { audienceWhitelist: ["https://other.example/mcp"] },
		},
		{ label: "wrong resource type", overrides: { type: "api" } },
		{
			label: "malformed scope group",
			overrides: { approvedScopes: { connectionsScopes: "mcp:apps.read" } },
		},
		{
			label: "attribute object is not a capability",
			overrides: {
				approvedScopes: { attributesScopes: [{ name: "mcp:apps.read" }] },
			},
		},
	])("rejects provider metadata with $label", async ({ overrides }) => {
		mocks.loadDescopeMcpServer.mockResolvedValue({
			...providerServer,
			...overrides,
		});
		expect(await stageConsent()).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "scope_missing",
		});
	});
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
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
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
		expect(mocks.searchConsents).toHaveBeenCalledWith({
			userId: input.descopeUserId,
			consentId: input.consentId,
		});
	});

	it("checks dynamic write exceptions at consent and again for an existing grant", async () => {
		const scopes = ["mcp:apps.write"];
		mocks.loadDescopeMcpServer.mockResolvedValue({
			...providerServer,
			approvedScopes: { connectionsScopes: [{ name: "mcp:apps.write" }] },
		});
		const resource = await mocks.getMcpConsentResource();
		resource.metadata.mcpConfig.protectedResourceMetadata.scopes_supported.push(
			scopes[0],
		);
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ approvedScopes: scopes }),
		);
		mocks.searchConsents.mockResolvedValue(providerConsent(scopes));
		const grant = { ...input, tokenScopes: scopes };
		for (const [expiresAt, allowed] of [
			["2999-01-01T00:00:00.000Z", true],
			["2000-01-01T00:00:00.000Z", false],
		] as const) {
			mockOrganizationMetadata(() => inboundException("audit", expiresAt));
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
		expect((await verifyGrant()).allowed).toBe(true);
		mockOrganizationMetadata((tenantId) =>
			tenantId === tenantIds[1]
				? { mcpInboundClientPolicy: { mode: "enforce", entries: [] } }
				: {},
		);
		expect(await stageConsent()).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
		expect(await verifyGrant()).toMatchObject({
			allowed: false,
			reason: "client_not_allowed",
		});
	});

	it("rejects a client registered only to a different MCP resource", async () => {
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{ ...verifiedClient, mcpServerId: "different-server" },
		]);

		expect(await stageConsent()).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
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

	it("judges a re-sign-in without a Tedix selection against the person's newest live grant", async () => {
		const newer = selection({
			revision: nextRevision,
			selectedTenantIds: [tenantIds[0]!],
		});
		const older = selection();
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
		// An ended or expired sign-in is never inherited. Its unused provider
		// consent is deleted, so the client's next sign-in shows the consent screen.
		mocks.listMcpConsentGrants.mockResolvedValue([]);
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
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
	});

	it("does not stage consent for an invited member with provider tenant membership", async () => {
		mocks.getMemberByUserId.mockResolvedValue({ status: "invited" });
		await expect(stageConsent()).resolves.toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
	});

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
		expect(mocks.deleteConsents).not.toHaveBeenCalled();
		expect(mocks.replaceMcpConsentSelection).not.toHaveBeenCalled();
		const revoked = await revokeHumanMcpConsent(
			{} as never,
			env,
			input.descopeUserId,
			{ clientId: input.clientId, resourceUrl: input.resourceUrl },
		);
		expect(revoked).toMatch(/^[0-9a-f-]{36}$/);
		expect(mocks.replaceMcpConsentSelection).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				status: "revoked",
				selectedTenantIds: [],
				approvedScopes: [],
			}),
		);
	});

	it("rejects staging and verification for a tenant lost from Descope membership", async () => {
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { userTenants: [{ tenantId: tenantIds[0] }] },
		});
		expect(await stageConsent()).toBeNull();
		expect(mocks.stageMcpConsentPending).not.toHaveBeenCalled();
		await expect(verifyGrant()).resolves.toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});
});

describe("human authorization management", () => {
	const row = {
		...selection({ selectedTenantIds: [tenantIds[0]!] }),
		descopeUserId: input.descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
		updatedAt: "today",
	};
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.searchDescopeMcpServerClients.mockResolvedValue([
			{ ...verifiedClient, name: "ChatGPT" },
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
		mocks.searchConsents.mockResolvedValue(providerConsent());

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
		expect(mocks.searchDescopeMcpServerClients).toHaveBeenCalledTimes(3);
		expect(mocks.searchConsents).toHaveBeenCalledTimes(2);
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
				{ ...verifiedClient, name: "Wrong application", ...mismatch },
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
	});
});

describe("explicit human platform administration", () => {
	const request = { ...input, tokenScopes: ["platform:admin"] };
	beforeEach(() => {
		mockMultiOrgGrant();
		mocks.loadDescopeMcpServer.mockResolvedValue({
			...providerServer,
			approvedScopes: {
				permissionsScopes: [{ name: "platform:admin" }],
			},
		});
		mockOrganizationMetadata(() =>
			inboundException("enforce", "2999-01-01T00:00:00.000Z"),
		);
		mocks.searchConsents.mockResolvedValue(
			providerConsent(request.tokenScopes),
		);
		mocks.getMcpConsentSelection.mockResolvedValue(
			selection({ approvedScopes: request.tokenScopes }),
		);
	});
	it.each(["owner", "admin"])(
		"rejects platform consent for project role %s even with a tenant platform role",
		async (role) => {
			mocks.loadByUserId.mockResolvedValue({
				ok: true,
				data: {
					roleNames: [role],
					userTenants: tenantIds.map((tenantId) => ({
						tenantId,
						roleNames: ["platform-admin"],
					})),
				},
			});

			await expect(
				stageConsent({ approvedScopes: request.tokenScopes }),
			).resolves.toBeNull();
			await expect(verifyGrant(request)).resolves.toMatchObject({
				allowed: false,
				reason: "scope_missing",
			});
			expect(mocks.deleteConsents).not.toHaveBeenCalled();
		},
	);
	it("does not let platform authority bypass selected organization membership", async () => {
		mocks.loadByUserId.mockResolvedValue(platformAdmin([tenantIds[0]!]));

		await expect(
			stageConsent({ approvedScopes: request.tokenScopes }),
		).resolves.toBeNull();
		await expect(verifyGrant(request)).resolves.toMatchObject({
			allowed: false,
			reason: "membership_missing",
		});
	});
	it("uses the last verified snapshot and overlaps the live platform role read when the snapshot stalls", async () => {
		vi.useFakeTimers();
		try {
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
		} finally {
			vi.useRealTimers();
		}
	});

	it("rereads only the user's role on later requests and ends access once it is removed", async () => {
		mocks.loadByUserId.mockResolvedValueOnce(platformAdmin());
		await expect(verifyGrant(request)).resolves.toMatchObject({
			allowed: true,
		});
		mocks.searchConsents.mockRejectedValue(
			new Error("consent read unavailable"),
		);
		mocks.loadByUserId.mockResolvedValue({
			ok: true,
			data: { ...platformAdmin().data, roleNames: [] },
		});
		await expect(verifyGrant(request)).resolves.toMatchObject({
			allowed: false,
			reason: "scope_missing",
		});
		mocks.loadByUserId.mockResolvedValue({ ok: false });
		await expect(verifyGrant(request)).resolves.toMatchObject({
			allowed: false,
			reason: "provider_unavailable",
		});
	});
});
