import { createRouterClient } from "@orpc/server";
import { CmsDeprovisionReservationConflictError } from "@tedix/db/queries/cms-deprovision-operations";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { sitesContractRouter } from "./sites";

const mocks = vi.hoisted(() => ({
	listSiteVersionProjects: vi.fn(),
	fallbackControl: vi.fn(async () => "generation"),
	getCmsSiteByIdForOrganization: vi.fn(),
	getCmsSiteById: vi.fn(),
	loadEditorial: vi.fn(),
	propose: vi.fn(),
	audit: vi.fn(),
	getCmsSiteBySlug: vi.fn(),
	getCmsSiteByHostname: vi.fn(),
	registerCmsSiteIfAbsent: vi.fn(),
	registerCmsSiteWithinQuota: vi.fn(),
	activateCmsSiteAfterMedia: vi.fn(),
	getAppBySlug: vi.fn(),
	createApp: vi.fn(),
	upsertCmsGatewayMember: vi.fn(),
	getGateways: vi.fn(),
	purgeDiscovery: vi.fn(),
	purgeAggregate: vi.fn(),
	updateCmsSiteDomain: vi.fn(),
	listCmsSitesByOrganization: vi.fn(),
	pauseCmsSiteUnlessRestoring: vi.fn(),
	restoreCmsSiteUnlessDeprovisioning: vi.fn(),
	getAppsByOrganization: vi.fn(),
	getOrganizationById: vi.fn(),
	getOrganizationFeatures: vi.fn(),
	getTenantBundleSummary: vi.fn(),
	listTenantBundleRecoveryPoints: vi.fn(),
	getCmsDeprovisionOperationForOrganization: vi.fn(),
	reserveCmsDeprovisionOperation: vi.fn(),
	inspectCmsProviderResources: vi.fn(),
	reserveCmsDomainClaim: vi.fn(),
	getCmsDomainClaimForSite: vi.fn(),
	listCmsDomainClaimsForSite: vi.fn(),
	beginCmsDomainProvisioning: vi.fn(),
	finishCmsDomainProvisioning: vi.fn(),
	activateCmsDomainClaim: vi.fn(),
	activateCmsWwwAliasClaim: vi.fn(),
	beginRemovingCmsDomainClaim: vi.fn(),
	beginRemovingReplacedCmsDomainClaim: vi.fn(),
	removeCmsDomainClaim: vi.fn(),
	createCmsCustomHostname: vi.fn(),
	getCmsCustomHostname: vi.fn(),
	findCmsCustomHostname: vi.fn(),
	deleteCmsCustomHostname: vi.fn(),
	verifyCmsDnsChallenge: vi.fn(),
	verifyCmsDnsTarget: vi.fn(),
	verifyCmsDnsZoneApex: vi.fn(),
	getCmsRecoveryCapture: vi.fn(),
	purgeCmsRecoveryCapture: vi.fn(),
	inspectLatestCmsRecoveryCapture: vi.fn(),
	startCmsSiteRestore: vi.fn(),
}));
vi.mock("../../services/cms-published-fallback", () => ({
	controlCmsPublishedFallback: mocks.fallbackControl,
}));
vi.mock("../../services/cms-recovery-resources", () => ({
	getCmsRecoveryCapture: mocks.getCmsRecoveryCapture,
	purgeCmsRecoveryCapture: mocks.purgeCmsRecoveryCapture,
	inspectLatestCmsRecoveryCapture: mocks.inspectLatestCmsRecoveryCapture,
	startCmsSiteRestore: mocks.startCmsSiteRestore,
}));
vi.mock("@tedix/db/queries/cms-domain-claims", () => ({
	reserveCmsDomainClaim: mocks.reserveCmsDomainClaim,
	getCmsDomainClaimForSite: mocks.getCmsDomainClaimForSite,
	listCmsDomainClaimsForSite: mocks.listCmsDomainClaimsForSite,
	beginCmsDomainProvisioning: mocks.beginCmsDomainProvisioning,
	finishCmsDomainProvisioning: mocks.finishCmsDomainProvisioning,
	activateCmsDomainClaim: mocks.activateCmsDomainClaim,
	activateCmsWwwAliasClaim: mocks.activateCmsWwwAliasClaim,
	beginRemovingCmsDomainClaim: mocks.beginRemovingCmsDomainClaim,
	beginRemovingReplacedCmsDomainClaim:
		mocks.beginRemovingReplacedCmsDomainClaim,
	removeCmsDomainClaim: mocks.removeCmsDomainClaim,
}));
vi.mock("../../services/cms-custom-hostnames", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../services/cms-custom-hostnames")
	>()),
	createCmsCustomHostname: mocks.createCmsCustomHostname,
	getCmsCustomHostname: mocks.getCmsCustomHostname,
	findCmsCustomHostname: mocks.findCmsCustomHostname,
	deleteCmsCustomHostname: mocks.deleteCmsCustomHostname,
	verifyCmsDnsChallenge: mocks.verifyCmsDnsChallenge,
	verifyCmsDnsTarget: mocks.verifyCmsDnsTarget,
	verifyCmsDnsZoneApex: mocks.verifyCmsDnsZoneApex,
}));
vi.mock(
	"@tedix/db/queries/cms-deprovision-operations",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cms-deprovision-operations")
		>()),
		getCmsDeprovisionOperationForOrganization:
			mocks.getCmsDeprovisionOperationForOrganization,
		reserveCmsDeprovisionOperation: mocks.reserveCmsDeprovisionOperation,
	}),
);
vi.mock("../../services/cms-provider-resources", () => ({
	inspectCmsProviderResources: mocks.inspectCmsProviderResources,
}));

vi.mock("@tedix/db/queries/cms-sites", () => ({
	getCmsSiteByIdForOrganization: mocks.getCmsSiteByIdForOrganization,
	getCmsSiteById: mocks.getCmsSiteById,
	getCmsSiteBySlug: mocks.getCmsSiteBySlug,
	getCmsSiteByHostname: mocks.getCmsSiteByHostname,
	registerCmsSiteIfAbsent: mocks.registerCmsSiteIfAbsent,
	registerCmsSiteWithinQuota: mocks.registerCmsSiteWithinQuota,
	activateCmsSiteAfterMedia: mocks.activateCmsSiteAfterMedia,
	updateCmsSiteDomain: mocks.updateCmsSiteDomain,
	listCmsSitesByOrganization: mocks.listCmsSitesByOrganization,
	pauseCmsSiteUnlessRestoring: mocks.pauseCmsSiteUnlessRestoring,
	restoreCmsSiteUnlessDeprovisioning: mocks.restoreCmsSiteUnlessDeprovisioning,
}));
vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/app-records")>()),
	createApp: mocks.createApp,
}));
vi.mock("@tedix/db/queries/app-gateway-membership", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/app-gateway-membership")
	>()),
	upsertCmsGatewayMember: mocks.upsertCmsGatewayMember,
}));
vi.mock("@tedix/db/queries/organization-members", () => ({
	getOrganizationAggregatorGateways: mocks.getGateways,
}));
vi.mock("./app-discovery-cache", () => ({
	purgeMcpDiscoveryCache: mocks.purgeDiscovery,
}));
vi.mock("../../lib/mcp-subscriptions", () => ({
	purgeMcpAggregateCache: mocks.purgeAggregate,
}));
// The platform CMS app every authoring proxy links to by id.
const CMS_APP = {
	id: "77777777-7777-4777-8777-777777777777",
	slug: "cms",
	organizationId: "platform-org",
};
vi.mock("@tedix/db/queries/aggregate-app-links", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/aggregate-app-links")
	>()),
	getAggregateAppLinkTargets: vi.fn(async () => [CMS_APP]),
}));
vi.mock("@tedix/db/queries/docs-sites/sites", () => ({
	getDocsSiteById: vi.fn(async () => null),
	listDocsSites: vi.fn(async () => []),
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppBySlug: mocks.getAppBySlug,
	getAppsByOrganization: mocks.getAppsByOrganization,
}));
vi.mock("@tedix/db/queries/organizations", () => ({
	getOrganizationById: mocks.getOrganizationById,
	getOrganizationFeatures: mocks.getOrganizationFeatures,
}));
vi.mock("@tedix/db/queries/tenant-bundles", () => ({
	getTenantBundleSummary: mocks.getTenantBundleSummary,
	listTenantBundleRecoveryPoints: mocks.listTenantBundleRecoveryPoints,
}));
vi.mock("@tedix/db/queries/site-versions", () => ({
	listSiteVersionProjects: mocks.listSiteVersionProjects,
}));
vi.mock("@tedix/auth/descope", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/descope")>()),
	loadUserTenantEditorialIdentity: mocks.loadEditorial,
}));
vi.mock("../../services/cms-editor-proposals", () => ({
	proposeCmsEditorDraft: mocks.propose,
}));

vi.mock("../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../audit-helpers")>()),
	emitAuditEvent: mocks.audit,
}));

const organization = { id: "org-1", slug: "acme" };
const cmsSite = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: "org-1",
	slug: "acme",
	name: "Acme",
	description: null,
	status: "active" as const,
	canonicalUrl: "https://www.acme.test",
	customDomain: "www.acme.test",
	publicPathPrefix: null,
	templateSlug: "tedix",
	config: null,
	mcpAppId: null,
	authoringAppId: "22222222-2222-4222-8222-222222222222",
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

function cmsResourceEnv(exists = true): CloudflareEnv {
	return {
		CMS: {
			fetch: vi.fn().mockImplementation(async (request: Request) =>
				Response.json({
					success: true,
					bucketName: "tedix-cms-media-acme",
					exists: request.method === "GET" ? exists : true,
					created: request.method === "POST" ? !exists : undefined,
				}),
			),
		},
		PLATFORM_SERVICE_TOKEN: "test",
		CF_CMS_HOSTNAMES_TOKEN: "scoped-test-token",
		CF_CMS_SAAS_ZONE_ID: "00000000000000000000000000000001",
		CF_CMS_SAAS_TARGET_DOMAIN: "cms.tedix.dev",
	} as unknown as CloudflareEnv;
}

function client(
	platform = false,
	env = cmsResourceEnv(),
	permissions = ["apps:read", "settings:manage"],
	authType: BaseContext["authType"] = "user",
	organizationId: string | null = organization.id,
	machineScopes: string[] = [],
) {
	const context = {
		authType,
		apiKey:
			authType === "apikey"
				? { id: "test-api-key", name: "Machine", scopes: machineScopes }
				: undefined,
		db: {} as BaseContext["db"],
		env,
		headers: new Headers(),
		organizationId: organizationId ?? undefined,
		url: new URL("https://api.tedix.test/rpc/sites"),
		user: {
			aud: "test",
			dct: "tenant",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions,
			roles: [],
			scope: platform ? "platform:admin" : "",
			sub: "owner-1",
		},
	} as BaseContext;
	return createRouterClient(sitesContractRouter, { context });
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getGateways.mockResolvedValue(new Map());
	mocks.inspectLatestCmsRecoveryCapture.mockResolvedValue({ verified: false });
	mocks.getOrganizationById.mockResolvedValue(organization);
	mocks.listSiteVersionProjects.mockResolvedValue([]);
	mocks.getOrganizationFeatures.mockResolvedValue({ maxCmsSites: 5 });
	mocks.getCmsSiteBySlug.mockResolvedValue(cmsSite);
	mocks.getAppBySlug.mockResolvedValue(null);
	mocks.getCmsSiteByIdForOrganization.mockResolvedValue(cmsSite);
	mocks.pauseCmsSiteUnlessRestoring.mockResolvedValue(true);
	mocks.restoreCmsSiteUnlessDeprovisioning.mockResolvedValue(true);
	mocks.listCmsSitesByOrganization.mockResolvedValue([cmsSite]);
	mocks.getAppsByOrganization.mockResolvedValue([
		{ id: cmsSite.authoringAppId, slug: "cms-acme" },
	]);
	mocks.getTenantBundleSummary.mockResolvedValue({ activeVersion: 7 });
	mocks.listTenantBundleRecoveryPoints.mockResolvedValue([
		{ version: 7, deployedAt: cmsSite.updatedAt, active: true },
	]);
	mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue(null);
	mocks.inspectCmsProviderResources.mockResolvedValue({
		theme: { identifier: `cms-theme-${cmsSite.slug}`, state: "present" },
		durableObject: { identifier: `EmDashDB:${cmsSite.slug}`, state: "present" },
	});
});

describe("site lifecycle confirmation", () => {
	const archive = {
		siteId: cmsSite.id,
		action: "archive",
		confirmation: cmsSite.slug,
	} as const;
	const deprovision = { siteId: cmsSite.id, confirmation: cmsSite.slug };
	const queuedReceipt = {
		id: cmsSite.id,
		organizationId: organization.id,
		slug: cmsSite.slug,
		authoringAppId: cmsSite.authoringAppId,
		status: "queued",
		stage: "queued",
		deleted: [],
		errors: [],
	};

	function deprovisionEnv() {
		const create = vi.fn().mockResolvedValue({ id: cmsSite.id });
		const get = vi.fn().mockRejectedValue(new Error("not found"));
		const env = {
			CMS_DEPROVISION_WORKFLOW: { create, get },
		} as unknown as CloudflareEnv;
		return { create, get, env };
	}

	it("distinguishes unverified provider resources in the cleanup plan", async () => {
		mocks.inspectCmsProviderResources.mockResolvedValue({
			theme: { identifier: "theme", state: "unknown" },
			durableObject: { identifier: "db", state: "unknown" },
		});
		const { dependencies } = await client().getDeprovisionPlan({
			siteId: cmsSite.id,
		});
		const byKind = new Map(dependencies.map((part) => [part.kind, part]));
		expect(byKind.get("durable_object")?.status).toBe("unknown");
		expect(byKind.get("theme")).toMatchObject({
			status: "unknown",
			destructive: false,
		});
		expect(byKind.has("sandbox")).toBe(false);
	});

	it("blocks saved pages before and after an authorized archive", async () => {
		await expect(client().setLifecycle(archive)).resolves.toMatchObject({
			status: "paused",
		});
		const block = [expect.anything(), cmsSite.slug, "block", "lifecycle"];
		expect(mocks.fallbackControl.mock.calls).toEqual([block, block]);
		const [before, after] = mocks.fallbackControl.mock.invocationCallOrder;
		const [pause] = mocks.pauseCmsSiteUnlessRestoring.mock.invocationCallOrder;
		expect(before).toBeLessThan(pause!);
		expect(after).toBeGreaterThan(pause!);
		expect(mocks.pauseCmsSiteUnlessRestoring).toHaveBeenCalledWith(
			expect.anything(),
			{
				id: cmsSite.id,
				organizationId: organization.id,
				authoringAppId: cmsSite.authoringAppId,
			},
		);
	});

	it("does not pause when the fallback tombstone cannot be written", async () => {
		mocks.fallbackControl.mockRejectedValueOnce(
			new Error("coordinator unavailable"),
		);
		await expect(client().setLifecycle(archive)).rejects.toThrow(
			"coordinator unavailable",
		);
		expect(mocks.pauseCmsSiteUnlessRestoring).not.toHaveBeenCalled();
	});

	it("rejects archive when a restore closes the site before the conditional pause", async () => {
		mocks.pauseCmsSiteUnlessRestoring.mockResolvedValue(false);
		await expect(client().setLifecycle(archive)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("rejects unarchive while a restore fence remains closed", async () => {
		mocks.restoreCmsSiteUnlessDeprovisioning.mockResolvedValue(false);
		await expect(
			client().setLifecycle({ ...archive, action: "restore" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("rejects a wrong slug and a site outside the owner's organization", async () => {
		await expect(
			client().setLifecycle({ ...archive, confirmation: "other" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		await expect(client().setLifecycle(archive)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.pauseCmsSiteUnlessRestoring).not.toHaveBeenCalled();
	});

	it("starts cleanup only after exact slug confirmation", async () => {
		const { create, env } = deprovisionEnv();
		mocks.reserveCmsDeprovisionOperation.mockResolvedValue(queuedReceipt);
		const api = client(false, env);
		await expect(
			api.deprovision({ ...deprovision, confirmation: "wrong" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		await expect(api.deprovision(deprovision)).resolves.toMatchObject({
			status: "queued",
			operationId: cmsSite.id,
		});
		expect(create).toHaveBeenCalledOnce();
	});

	it("reports an atomic reservation conflict without starting cleanup", async () => {
		mocks.reserveCmsDeprovisionOperation.mockRejectedValue(
			new CmsDeprovisionReservationConflictError("restore_fenced"),
		);
		const { create, env } = deprovisionEnv();
		await expect(
			client(false, env).deprovision(deprovision),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(create).not.toHaveBeenCalled();
	});

	it("reports a failed saved-page block before reserving cleanup", async () => {
		mocks.fallbackControl.mockRejectedValueOnce(
			new Error("coordinator unavailable"),
		);
		const { create, env } = deprovisionEnv();
		await expect(
			client(false, env).deprovision(deprovision),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
	});

	it("keeps the final cleanup receipt readable after the site row is deleted", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...queuedReceipt,
			status: "succeeded",
			deleted: ["durable_object", "site"],
		});
		await expect(
			client().getDeprovisionStatus({ siteId: cmsSite.id }),
		).resolves.toMatchObject({
			status: "succeeded",
			deleted: ["durable_object", "site"],
		});
	});

	it("reuses a running cleanup without dispatching a second Workflow", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...queuedReceipt,
			status: "running",
		});
		const { create, get, env } = deprovisionEnv();
		get.mockResolvedValue({
			status: vi.fn().mockResolvedValue({ status: "running" }),
		});
		await expect(
			client(false, env).deprovision(deprovision),
		).resolves.toMatchObject({ status: "running", operationId: cmsSite.id });
		expect(create).not.toHaveBeenCalled();
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
	});
});

describe("site recovery", () => {
	const captureId = "33333333-3333-4333-8333-333333333333";
	const capture = { siteId: cmsSite.id, captureId };
	const confirmedCapture = { ...capture, confirmation: cmsSite.slug };

	it("starts a restore only for the active owned site after exact slug confirmation", async () => {
		const api = client();
		await expect(
			api.startCmsSiteRestore({ ...capture, confirmation: "wrong" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce({
			...cmsSite,
			status: "paused",
		});
		await expect(
			api.startCmsSiteRestore(confirmedCapture),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.startCmsSiteRestore).not.toHaveBeenCalled();

		mocks.startCmsSiteRestore.mockResolvedValue({
			...capture,
			generation: "44444444-4444-4444-8444-444444444444",
			phase: "claimed",
			createdAt: "2026-09-29T00:00:00.000Z",
			updatedAt: "2026-09-29T00:00:00.000Z",
		});
		await api.startCmsSiteRestore({ ...confirmedCapture, mode: "roundtrip" });
		expect(mocks.startCmsSiteRestore).toHaveBeenCalledWith(expect.anything(), {
			...capture,
			slug: cmsSite.slug,
			mode: "roundtrip",
		});
	});

	it("does not promise a restore even after a verified capture", async () => {
		mocks.inspectLatestCmsRecoveryCapture.mockResolvedValue({
			verified: true,
			captureId,
		});
		const { recoverable } = await client().getRecoveryManifest({
			siteId: cmsSite.id,
		});
		expect(recoverable).toBe(false);
	});

	it("retains owner access to capture status and confirmed purge after deprovision", async () => {
		const api = client();
		mocks.purgeCmsRecoveryCapture.mockResolvedValue({
			...capture,
			status: "purged",
		});
		const unconfirmed = { ...capture, confirmation: "wrong" };
		await expect(
			api.purgeCmsRecoveryCapture(unconfirmed),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			id: cmsSite.id,
			organizationId: organization.id,
			slug: cmsSite.slug,
			status: "succeeded",
		});
		mocks.getCmsRecoveryCapture.mockResolvedValue({
			...capture,
			status: "verified",
		});
		await expect(api.getCmsRecoveryCapture(capture)).resolves.toMatchObject({
			status: "verified",
		});
		await expect(
			api.purgeCmsRecoveryCapture(unconfirmed),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.purgeCmsRecoveryCapture).not.toHaveBeenCalled();
		await api.purgeCmsRecoveryCapture(confirmedCapture);
		expect(mocks.purgeCmsRecoveryCapture.mock.lastCall?.slice(1)).toEqual([
			cmsSite.slug,
			cmsSite.id,
			captureId,
		]);
		expect(
			mocks.getCmsDeprovisionOperationForOrganization.mock.lastCall?.[1],
		).toEqual({ siteId: cmsSite.id, organizationId: organization.id });
	});

	it("does not read or purge captures without an organization-scoped receipt", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		const api = client();
		await expect(api.getCmsRecoveryCapture(capture)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			api.purgeCmsRecoveryCapture(confirmedCapture),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.getCmsRecoveryCapture).not.toHaveBeenCalled();
		expect(mocks.purgeCmsRecoveryCapture).not.toHaveBeenCalled();
	});

	it("distinguishes unverified database storage from a missing media bucket", async () => {
		mocks.inspectCmsProviderResources.mockResolvedValue({
			theme: { identifier: "theme", state: "present" },
			durableObject: { identifier: "db", state: "unknown" },
		});
		const manifest = await client(
			false,
			cmsResourceEnv(false),
		).getRecoveryManifest({
			siteId: cmsSite.id,
		});
		expect(manifest.recoverable).toBe(false);
		expect(
			manifest.resources.find(({ kind }) => kind === "durable_object")?.state,
		).toBe("unknown");
		expect(manifest.resources.find(({ kind }) => kind === "media")?.state).toBe(
			"missing",
		);
	});

	it("allows only platform administrators to request media repair", async () => {
		const env = cmsResourceEnv(false);
		const input = { slug: cmsSite.slug };
		await expect(
			client(false, env).repairCmsMedia(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(env.CMS.fetch).not.toHaveBeenCalled();
		await client(true, env).repairCmsMedia(input);
		const [request] = vi.mocked(env.CMS.fetch).mock.lastCall! as [Request];
		expect(request.method).toBe("POST");
		expect(request.headers.get("X-Tedix-CMS-Media-Intent")).toBe("repair");
	});
});

const registration = {
	slug: "acme-marketing",
	name: "Acme Marketing",
	authoringAppId: cmsSite.authoringAppId,
	templateSlug: "marketing" as const,
	customDomain: "landing.acme.test",
};

describe("CMS site registration", () => {
	it("requires a platform principal for binding provisioned resources", async () => {
		await expect(client().registerCms(registration)).rejects.toThrow(
			/Platform administrator/,
		);
		expect(mocks.registerCmsSiteIfAbsent).not.toHaveBeenCalled();
	});
	it("rejects an authoring app that targets a different site", async () => {
		await expect(client(true).registerCms(registration)).rejects.toThrow(
			/Authoring app/,
		);
		expect(mocks.registerCmsSiteIfAbsent).not.toHaveBeenCalled();
	});
	it("registers an owned authoring app before activating the site", async () => {
		const site = {
			...cmsSite,
			...registration,
			canonicalUrl: "https://landing.acme.test",
		};
		mocks.getCmsSiteBySlug.mockResolvedValue(null);
		mocks.getAppsByOrganization.mockResolvedValue([
			{
				id: registration.authoringAppId,
				metadata: {
					mcpConfig: {
						connectionLabel: site.slug,
						aggregateApps: [{ slug: "cms" }],
					},
				},
			},
		]);
		mocks.registerCmsSiteIfAbsent.mockResolvedValue({
			...site,
			status: "provisioning",
		});
		mocks.activateCmsSiteAfterMedia.mockResolvedValue(site);
		await client(true).registerCms(registration);
		expect(mocks.registerCmsSiteIfAbsent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: organization.id,
				authoringAppId: site.authoringAppId,
				slug: site.slug,
				status: "provisioning",
			}),
		);
		expect(mocks.activateCmsSiteAfterMedia).toHaveBeenCalledWith(
			expect.anything(),
			{ siteId: site.id, slug: site.slug },
		);
	});
});

describe("CMS site creation", () => {
	const input = {
		slug: "acme-marketing",
		name: "Acme Marketing",
		templateSlug: "marketing" as const,
	};
	const authoringApp = {
		id: "44444444-4444-4444-8444-444444444444",
		organizationId: organization.id,
		slug: "cms-acme-marketing",
		visibility: "private",
		metadata: {
			mcpConfig: {
				authMode: "authenticated",
				codeMode: true,
				expectedAudience: "https://cms-acme-marketing.mcp.tedix.dev/mcp",
				connectionLabel: input.slug,
				aggregateApps: [{ appId: CMS_APP.id, slug: "cms-renamed" }],
			},
		},
	};
	const site = {
		...cmsSite,
		id: "55555555-5555-4555-8555-555555555555",
		...input,
		authoringAppId: authoringApp.id,
		customDomain: null,
		canonicalUrl: "https://acme-marketing.cms.tedix.dev",
	};
	const provisioning = { ...site, status: "provisioning" };
	const siteIdentity = { siteId: site.id, slug: site.slug };

	it("requires tenant settings authority before creating any resource", async () => {
		await expect(
			client(false, cmsResourceEnv(), ["apps:read"]).createCms(input),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.createApp).not.toHaveBeenCalled();
		expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
	});

	it("rejects a new site at quota before creating its authoring resources", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValue(null);
		mocks.getOrganizationFeatures.mockResolvedValue({ maxCmsSites: 1 });
		await expect(client().createCms(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.createApp).not.toHaveBeenCalled();
		expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
	});

	it("creates an unpublished site and reuses its authoring proxy when retried at quota", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValueOnce(null).mockResolvedValue(site);
		mocks.getOrganizationFeatures.mockResolvedValue(null);
		mocks.listCmsSitesByOrganization
			.mockResolvedValueOnce([])
			.mockResolvedValue([site]);
		const gateway = {
			id: "gateway",
			slug: "acme-unified",
			organizationId: organization.id,
		};
		mocks.getGateways.mockResolvedValue(
			new Map([[organization.id, { slug: gateway.slug }]]),
		);
		mocks.getAppBySlug
			.mockImplementation(async (_db, slug) =>
				slug === gateway.slug ? gateway : authoringApp,
			)
			.mockResolvedValueOnce(null);
		mocks.createApp.mockResolvedValue(authoringApp);
		mocks.upsertCmsGatewayMember.mockResolvedValue([gateway]);
		mocks.registerCmsSiteWithinQuota.mockResolvedValue(provisioning);
		mocks.activateCmsSiteAfterMedia.mockResolvedValue(site);
		mocks.getTenantBundleSummary.mockResolvedValue({ activeVersion: null });

		const env = cmsResourceEnv();
		const api = client(false, env);
		const first = await api.createCms(input);
		expect(first.readyForAuthoring).toBe(false);
		expect(first.published).toBe(false);
		await expect(api.createCms(input)).resolves.toEqual(first);

		const [, app] = mocks.createApp.mock.lastCall!;
		expect(app).toMatchObject({
			organizationId: organization.id,
			metadata: {
				mcpConfig: {
					connectionLabel: input.slug,
					aggregateApps: [{ appId: CMS_APP.id, slug: CMS_APP.slug }],
				},
			},
		});
		expect(mocks.createApp).toHaveBeenCalledOnce();
		expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: organization.id,
				authoringAppId: authoringApp.id,
				slug: site.slug,
				status: "provisioning",
			}),
			1,
		);
		expect(mocks.activateCmsSiteAfterMedia).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			siteIdentity,
		);
		const requests = vi
			.mocked(env.CMS.fetch)
			.mock.calls.map(([request]) => request as Request);
		expect(
			requests.map((request) =>
				request.headers.get("X-Tedix-CMS-Media-Intent"),
			),
		).toEqual(["create", "repair"]);
		expect(requests[0]!.headers.get("X-Tedix-CMS-Site-Id")).toBe(site.id);
		expect(mocks.upsertCmsGatewayMember).toHaveBeenLastCalledWith(
			expect.anything(),
			organization.id,
			gateway.id,
			{
				slug: authoringApp.slug,
				appId: authoringApp.id,
				connectionLabel: input.slug,
				prefix: "cms_acme_marketing",
			},
		);
		expect(mocks.purgeDiscovery).toHaveBeenCalledWith(env, gateway.id, [
			gateway,
		]);
		expect(mocks.purgeAggregate).toHaveBeenCalledTimes(2);
	});

	it("rejects a foreign site slug before making an authoring app", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValue({
			...site,
			organizationId: "foreign-org",
		});
		await expect(client().createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.createApp).not.toHaveBeenCalled();
	});

	it("rejects a same-slug authoring app with another target", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValue(null);
		mocks.getAppBySlug.mockResolvedValue({
			...authoringApp,
			metadata: {
				mcpConfig: {
					connectionLabel: "other",
					aggregateApps: [{ slug: "cms" }],
				},
			},
		});
		await expect(client().createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
	});

	it.each([
		{ status: "active", published: true },
		{ status: "paused", published: false },
	])(
		"reports publication from the stored site after a domain change ($status)",
		async ({ status, published }) => {
			mocks.getCmsSiteBySlug.mockResolvedValue({
				...site,
				status,
				canonicalUrl: "https://example.com",
			});
			mocks.getAppBySlug.mockResolvedValue(authoringApp);
			await expect(client().createCms(input)).resolves.toMatchObject({
				siteId: site.id,
				url: "https://example.com",
				readyForAuthoring: published,
				published,
			});
			expect(mocks.createApp).not.toHaveBeenCalled();
			expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
		},
	);

	it("leaves a non-serving site for retry if media provisioning fails", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValue(null);
		mocks.getAppBySlug.mockResolvedValue(authoringApp);
		mocks.registerCmsSiteWithinQuota.mockResolvedValue(provisioning);
		const env = cmsResourceEnv();
		vi.mocked(env.CMS.fetch).mockResolvedValue(
			Response.json(
				{ success: false, error: "Bucket unavailable" },
				{ status: 503 },
			),
		);
		await expect(client(false, env).createCms(input)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledOnce();
		expect(mocks.activateCmsSiteAfterMedia).not.toHaveBeenCalled();
	});

	it("does not activate when deprovision wins after media readback", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValue(null);
		mocks.getAppBySlug.mockResolvedValue(authoringApp);
		mocks.registerCmsSiteWithinQuota.mockResolvedValue(provisioning);
		mocks.activateCmsSiteAfterMedia.mockResolvedValue(null);
		const env = cmsResourceEnv(false);
		await expect(client(false, env).createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(env.CMS.fetch).toHaveBeenCalledOnce();
		expect(mocks.activateCmsSiteAfterMedia).toHaveBeenCalledWith(
			expect.anything(),
			siteIdentity,
		);
	});

	it.each([
		{ winner: { ...site, organizationId: "foreign-org" }, code: "CONFLICT" },
		{ winner: null, code: "FORBIDDEN" },
	])(
		"stops a losing create after the quota or slug race ($code)",
		async ({ winner, code }) => {
			mocks.getCmsSiteBySlug
				.mockResolvedValueOnce(null)
				.mockResolvedValueOnce(winner);
			mocks.getAppBySlug.mockResolvedValue(authoringApp);
			mocks.registerCmsSiteWithinQuota.mockResolvedValue(null);
			const env = cmsResourceEnv();
			await expect(client(false, env).createCms(input)).rejects.toMatchObject({
				code,
			});
			expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledOnce();
			expect(env.CMS.fetch).not.toHaveBeenCalled();
		},
	);
});

it("exposes version reads and checks only to platform administrators", async () => {
	await client().list();
	expect(mocks.listSiteVersionProjects).not.toHaveBeenCalled();
	await client(true).list();
	expect(mocks.listSiteVersionProjects).toHaveBeenCalledWith(
		expect.anything(),
		organization.id,
	);
	await expect(
		client().runReconciliation({ checkVersions: true }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("opens each CMS site's editor on its platform host, even with a custom domain", async () => {
	const {
		sites: [site],
	} = await client().list();
	expect(site?.url).toBe("https://www.acme.test");
	expect(site?.editorUrl).toMatch(
		/^https:\/\/acme\.cms\.tedix\.(dev|tech)\/_emdash\/admin$/,
	);
});

describe("CMS canonical domain updates", () => {
	const customDomain = "example.test";
	const input = { siteId: cmsSite.id, customDomain };

	it("requires platform authority", async () => {
		await expect(client().updateCmsDomain(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.updateCmsSiteDomain).not.toHaveBeenCalled();
	});
	it("rejects another site's hostname", async () => {
		mocks.getCmsSiteByHostname.mockResolvedValueOnce({
			...cmsSite,
			id: "other",
		});
		await expect(client(true).updateCmsDomain(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.updateCmsSiteDomain).not.toHaveBeenCalled();
	});
	it("writes the owned site's domain and canonical URL together", async () => {
		const canonicalUrl = "https://example.test";
		mocks.updateCmsSiteDomain.mockResolvedValue({
			...cmsSite,
			customDomain,
			canonicalUrl,
		});
		await client(true).updateCmsDomain(input);
		expect(mocks.updateCmsSiteDomain).toHaveBeenCalledWith(expect.anything(), {
			id: cmsSite.id,
			organizationId: organization.id,
			customDomain,
			canonicalUrl,
		});
	});

	it("does not update an unowned site", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		await expect(
			client(true).updateCmsDomain({ siteId: cmsSite.id, customDomain: null }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.updateCmsSiteDomain).not.toHaveBeenCalled();
	});
});

describe("tenant CMS domain claims", () => {
	const claimId = "44444444-4444-4444-8444-444444444444";
	const claimInput = { siteId: cmsSite.id, claimId };
	const claimKey = {
		id: claimId,
		organizationId: organization.id,
		siteId: cmsSite.id,
	};
	const hostname = "blog.acme.test";
	const domainInput = { siteId: cmsSite.id, hostname };
	const claim = {
		...claimKey,
		hostname,
		kind: "primary" as const,
		verificationToken: "a".repeat(64),
		providerHostnameId: null,
		status: "pending" as const,
		expiresAt: "2099-01-01T00:00:00.000Z",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
	const apex = "acme.test";
	const apexSite = { ...cmsSite, customDomain: apex };
	const alias = {
		...claim,
		hostname: `www.${apex}`,
		kind: "www_alias" as const,
	};
	const provider = {
		id: "provider-1",
		hostname,
		status: "active",
		ssl: { status: "active", validation_records: [] },
	};

	beforeEach(() => {
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: true });
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([]);
		mocks.getCmsDomainClaimForSite.mockResolvedValue(claim);
		mocks.reserveCmsDomainClaim.mockResolvedValue(claim);
		mocks.beginCmsDomainProvisioning.mockResolvedValue({
			...claim,
			status: "provisioning",
		});
		const bound = { ...claim, providerHostnameId: provider.id };
		mocks.finishCmsDomainProvisioning.mockResolvedValue(bound);
		mocks.activateCmsDomainClaim.mockResolvedValue({
			...bound,
			status: "active",
		});
		mocks.beginRemovingCmsDomainClaim.mockResolvedValue({
			...bound,
			status: "removing",
		});
		mocks.removeCmsDomainClaim.mockResolvedValue(true);
		mocks.verifyCmsDnsChallenge.mockResolvedValue(false);
		mocks.verifyCmsDnsTarget.mockResolvedValue(false);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(false);
		mocks.findCmsCustomHostname.mockResolvedValue(null);
		mocks.getCmsCustomHostname.mockResolvedValue(provider);
		mocks.createCmsCustomHostname.mockResolvedValue(provider);
		mocks.deleteCmsCustomHostname.mockResolvedValue(true);
	});

	it("requires content administration and keeps other organizations' sites inaccessible", async () => {
		await expect(
			client(false, cmsResourceEnv(), ["apps:read"]).beginCmsDomain(
				domainInput,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		await expect(client().beginCmsDomain(domainInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(client().verifyCmsDomain(claimInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(client().removeCmsDomain(claimInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.getCmsDomainClaimForSite).not.toHaveBeenCalled();
		expect(mocks.beginRemovingCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("requires entitlement and provider configuration before reserving a claim", async () => {
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: false });
		await expect(client().beginCmsDomain(domainInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: true });
		await expect(
			client(false, {} as CloudflareEnv).beginCmsDomain(domainInput),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("requires a single verified claim even for an already routed hostname", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue({
			...cmsSite,
			customDomain: hostname,
		});
		mocks.findCmsCustomHostname.mockResolvedValue(provider);
		const api = client();
		const first = await api.beginCmsDomain({
			siteId: cmsSite.id,
			hostname: " BLOG.ACME.TEST. ",
		});
		expect(first).toMatchObject({ claimId, hostname, status: "pending" });
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([claim]);
		await expect(api.getCmsDomain({ siteId: cmsSite.id })).resolves.toEqual(
			first,
		);
		await expect(api.beginCmsDomain(domainInput)).resolves.toEqual(first);
		await expect(
			api.beginCmsDomain({ siteId: cmsSite.id, hostname: "other.acme.test" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.reserveCmsDomainClaim).toHaveBeenCalledOnce();
		expect(mocks.reserveCmsDomainClaim.mock.lastCall?.[1]).toMatchObject({
			siteId: cmsSite.id,
			organizationId: organization.id,
			hostname,
		});
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("keeps a subdomain pending until TXT and its direct CNAME point to the owned site", async () => {
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.verifyCmsDnsTarget).not.toHaveBeenCalled();
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.verifyCmsDnsTarget).toHaveBeenCalledWith(
			hostname,
			"acme.cms.tedix.dev",
		);
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("provisions a flattened apex and waits for Cloudflare SSL activation", async () => {
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		mocks.getCmsCustomHostname.mockResolvedValueOnce({
			...provider,
			ssl: { status: "pending_validation" },
		});
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
			sslStatus: "pending_validation",
		});
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
		mocks.getCmsDomainClaimForSite.mockResolvedValue({
			...claim,
			providerHostnameId: provider.id,
		});
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "active",
		});
		expect(mocks.activateCmsDomainClaim).toHaveBeenCalledOnce();
		expect(mocks.activateCmsDomainClaim.mock.lastCall?.[1]).toEqual(claimKey);
		expect(mocks.createCmsCustomHostname).toHaveBeenCalledOnce();
		expect(mocks.finishCmsDomainProvisioning).toHaveBeenCalledWith(
			expect.anything(),
			{
				...claimKey,
				providerHostnameId: provider.id,
				provisioningStartedAt: claim.updatedAt,
			},
		);
	});

	it("does not create twice when another verifier holds the provisioning lease", async () => {
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsTarget.mockResolvedValue(true);
		mocks.beginCmsDomainProvisioning.mockResolvedValue(null);
		mocks.getCmsDomainClaimForSite
			.mockResolvedValueOnce(claim)
			.mockResolvedValueOnce({ ...claim, status: "provisioning" });
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			claimId,
			status: "provisioning",
		});
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.finishCmsDomainProvisioning).not.toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("retries a stale provisioning claim through a new fenced lease", async () => {
		mocks.getCmsDomainClaimForSite.mockResolvedValue({
			...claim,
			status: "provisioning",
		});
		mocks.beginCmsDomainProvisioning.mockResolvedValue({
			...claim,
			status: "provisioning",
			updatedAt: "2026-09-26T20:00:00.000Z",
		});
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsTarget.mockResolvedValue(true);
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			claimId,
			status: "active",
		});
		expect(mocks.beginCmsDomainProvisioning).toHaveBeenCalledOnce();
		expect(mocks.finishCmsDomainProvisioning).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				providerHostnameId: provider.id,
				provisioningStartedAt: "2026-09-26T20:00:00.000Z",
			}),
		);
	});

	it("retries removal after provider failure and deletes only the exact claim hostname", async () => {
		mocks.deleteCmsCustomHostname.mockRejectedValueOnce(
			new Error("Cloudflare unavailable"),
		);
		await expect(client().removeCmsDomain(claimInput)).rejects.toThrow(
			"Cloudflare unavailable",
		);
		expect(mocks.removeCmsDomainClaim).not.toHaveBeenCalled();
		await expect(client().removeCmsDomain(claimInput)).resolves.toEqual({
			removed: true,
		});
		expect(mocks.deleteCmsCustomHostname).toHaveBeenCalledWith(
			expect.anything(),
			provider.id,
			hostname,
		);
		expect(mocks.removeCmsDomainClaim).toHaveBeenCalledWith(
			expect.anything(),
			claimKey,
		);
	});

	it("refuses removal while hostname creation still holds its lease", async () => {
		mocks.getCmsDomainClaimForSite.mockResolvedValue({
			...claim,
			status: "provisioning",
		});
		mocks.beginRemovingCmsDomainClaim.mockResolvedValue(null);
		await expect(client().removeCmsDomain(claimInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.removeCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("removes a stale provisioning hostname by exact provider lookup", async () => {
		mocks.getCmsDomainClaimForSite.mockResolvedValue({
			...claim,
			status: "provisioning",
		});
		mocks.beginRemovingCmsDomainClaim.mockResolvedValue({
			...claim,
			status: "removing_provisioning",
		});
		mocks.findCmsCustomHostname.mockResolvedValue(provider);
		await expect(client().removeCmsDomain(claimInput)).resolves.toEqual({
			removed: true,
		});
		expect(mocks.findCmsCustomHostname.mock.lastCall?.[1]).toBe(hostname);
		expect(mocks.deleteCmsCustomHostname.mock.lastCall?.slice(1)).toEqual([
			provider.id,
			hostname,
		]);
	});

	it("finishes replacement cleanup when verification is retried after activation", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue({
			...cmsSite,
			customDomain: hostname,
			canonicalUrl: `https://${hostname}`,
		});
		const old = {
			...claim,
			id: "55555555-5555-4555-8555-555555555555",
			hostname: "old.acme.test",
			providerHostnameId: "provider-old",
			status: "active" as const,
		};
		const active = {
			...claim,
			providerHostnameId: provider.id,
			status: "active",
		};
		mocks.getCmsDomainClaimForSite.mockResolvedValue(active);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([active, old]);
		mocks.beginRemovingReplacedCmsDomainClaim.mockResolvedValue({
			...old,
			status: "removing",
		});
		await client().verifyCmsDomain(claimInput);
		expect(mocks.deleteCmsCustomHostname.mock.lastCall?.slice(1)).toEqual([
			old.providerHostnameId,
			old.hostname,
		]);
		expect(mocks.removeCmsDomainClaim.mock.lastCall?.[1]).toEqual({
			...claimKey,
			id: old.id,
		});
	});

	it("does not let verification of an older active claim clean the current hostname", async () => {
		mocks.getCmsDomainClaimForSite.mockResolvedValue({
			...claim,
			status: "active",
			providerHostnameId: provider.id,
		});
		mocks.getCmsSiteByIdForOrganization
			.mockResolvedValueOnce(cmsSite)
			.mockResolvedValueOnce({ ...cmsSite, customDomain: "new.acme.test" });
		await expect(client().verifyCmsDomain(claimInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.beginRemovingReplacedCmsDomainClaim).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
	});

	it.each(["tedix.dev", "www.tedix.dev", "tedix.tech", "blog.tedix.tech"])(
		"keeps %s on platform routing without a claim or provider configuration",
		async (customDomain) => {
			mocks.getCmsSiteByIdForOrganization.mockResolvedValue({
				...cmsSite,
				customDomain,
			});
			await expect(
				client(false, {} as CloudflareEnv).getCmsDomain({ siteId: cmsSite.id }),
			).resolves.toBeNull();
			await expect(client().beginCmsDomain(domainInput)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(client().removeCmsDomain(claimInput)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(mocks.listCmsDomainClaimsForSite).not.toHaveBeenCalled();
			expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
			expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
			expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
		},
	);

	it("does not delete an unbound provider hostname for a pending claim", async () => {
		mocks.beginRemovingCmsDomainClaim.mockResolvedValue({
			...claim,
			status: "removing",
		});
		await client().removeCmsDomain(claimInput);
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
	});

	it("reserves a separate www claim only for the site's verified apex", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(apexSite);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([
			{
				...claim,
				hostname: apex,
				status: "active",
				providerHostnameId: provider.id,
			},
		]);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		mocks.reserveCmsDomainClaim.mockResolvedValue(alias);
		await expect(
			client().beginCmsDomain({
				siteId: cmsSite.id,
				hostname: alias.hostname,
				redirectToApex: true,
			}),
		).resolves.toMatchObject({ hostname: alias.hostname, status: "pending" });
		expect(mocks.reserveCmsDomainClaim).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ hostname: alias.hostname, kind: "www_alias" }),
		);
		await expect(
			client().beginCmsDomain({
				siteId: cmsSite.id,
				hostname: "www.other.test",
				redirectToApex: true,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("keeps the www claim separate and requires its direct CNAME", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(apexSite);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([alias]);
		await expect(
			client().getCmsDomain({ siteId: cmsSite.id }),
		).resolves.toBeNull();
		await expect(
			client().getCmsDomain({ siteId: cmsSite.id, redirectToApex: true }),
		).resolves.toMatchObject({ claimId, hostname: alias.hostname });
		mocks.getCmsDomainClaimForSite.mockResolvedValue(alias);
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("activates a verified www alias without replacing the canonical claim", async () => {
		const boundAlias = { ...alias, providerHostnameId: provider.id };
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(apexSite);
		mocks.getCmsDomainClaimForSite.mockResolvedValue(boundAlias);
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsTarget.mockResolvedValue(true);
		mocks.getCmsCustomHostname.mockResolvedValue({
			...provider,
			hostname: alias.hostname,
		});
		mocks.activateCmsWwwAliasClaim.mockResolvedValue({
			...boundAlias,
			status: "active",
		});
		await client().verifyCmsDomain(claimInput);
		expect(mocks.activateCmsWwwAliasClaim).toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
		expect(mocks.beginRemovingReplacedCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("removes the www provider before removing its apex claim", async () => {
		const primary = {
			...claim,
			hostname: apex,
			status: "active" as const,
			providerHostnameId: "provider-apex",
		};
		const activeAlias = {
			...alias,
			id: "55555555-5555-4555-8555-555555555555",
			status: "active" as const,
			providerHostnameId: "provider-www",
		};
		mocks.getCmsDomainClaimForSite.mockResolvedValue(primary);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([primary, activeAlias]);
		mocks.beginRemovingCmsDomainClaim
			.mockResolvedValueOnce({ ...activeAlias, status: "removing" })
			.mockResolvedValueOnce({ ...primary, status: "removing" });
		await expect(client().removeCmsDomain(claimInput)).resolves.toEqual({
			removed: true,
		});
		expect(mocks.deleteCmsCustomHostname.mock.calls).toEqual([
			[expect.anything(), "provider-www", alias.hostname],
			[expect.anything(), "provider-apex", apex],
		]);
	});
});

describe("CMS draft proposal authority", () => {
	const input = {
		siteId: cmsSite.id,
		action: "rewrite" as const,
		draft: {
			collection: "posts",
			entryId: "entry",
			locale: "en",
			baseRevision: "rev",
			invocationId: "invocation-123456",
			fields: { title: "Draft title" },
		},
	};
	it("admits a current editorial tenant member without OS permissions and bills the site owner", async () => {
		mocks.getCmsSiteById.mockResolvedValue({
			...cmsSite,
			config: { blog: { authDescopeTenantId: "customer-editorial-tenant" } },
		});
		mocks.loadEditorial.mockResolvedValue({ roles: ["editor"] });
		mocks.propose.mockResolvedValue({
			invocationId: input.draft.invocationId,
			entryId: input.draft.entryId,
			locale: input.draft.locale,
			baseRevision: input.draft.baseRevision,
			values: { title: "Proposed title" },
		});
		await client(false, undefined, [], "user", null).proposeCmsEditorDraft(
			input,
		);
		expect(mocks.loadEditorial.mock.lastCall?.slice(1)).toEqual([
			"owner-1",
			"customer-editorial-tenant",
		]);
		expect(mocks.propose.mock.lastCall?.slice(1)).toEqual([
			organization.id,
			input,
			"owner-1",
		]);
		expect(mocks.audit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: "org-1",
				actorId: "owner-1",
				actorType: "user",
				resourceId: cmsSite.id,
			}),
		);
		expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain("Draft title");
	});
	it("rejects membership revoked in the selected site even with OS permissions", async () => {
		mocks.getCmsSiteById.mockResolvedValue({
			...cmsSite,
			config: { blog: { authDescopeTenantId: "another-tenant" } },
		});
		mocks.loadEditorial.mockResolvedValue(null);
		await expect(client().proposeCmsEditorDraft(input)).rejects.toThrow(
			"editorial membership",
		);
		expect(mocks.propose).not.toHaveBeenCalled();
	});
	it("rejects viewer membership and inactive sites", async () => {
		mocks.getCmsSiteById.mockResolvedValue(cmsSite);
		mocks.getOrganizationById.mockResolvedValue({
			...organization,
			descopeTenantId: "owner-tenant",
		});
		mocks.loadEditorial.mockResolvedValue({ roles: ["viewer"] });
		await expect(client().proposeCmsEditorDraft(input)).rejects.toThrow(
			"editorial membership",
		);
		mocks.getCmsSiteById.mockResolvedValue({ ...cmsSite, status: "paused" });
		await expect(client().proposeCmsEditorDraft(input)).rejects.toThrow(
			"unavailable",
		);
		expect(mocks.propose).not.toHaveBeenCalled();
	});
	it.each(["service-binding", "m2m", "tedi"] as const)(
		"rejects %s identities before site reads or inference",
		async (authType) => {
			await expect(
				client(false, undefined, [], authType).proposeCmsEditorDraft(input),
			).rejects.toThrow();
			expect(mocks.getCmsSiteById).not.toHaveBeenCalled();
			expect(mocks.propose).not.toHaveBeenCalled();
		},
	);
	it("refuses even a machine API key with the exact content scope before site reads", async () => {
		await expect(
			client(false, undefined, [], "apikey", null, [
				"mcp:content.write",
			]).proposeCmsEditorDraft(input),
		).rejects.toThrow("editor session");
		expect(mocks.getCmsSiteById).not.toHaveBeenCalled();
		expect(mocks.propose).not.toHaveBeenCalled();
	});
});
