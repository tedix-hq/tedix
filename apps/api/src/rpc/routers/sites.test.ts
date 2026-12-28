import { createRouterClient } from "@orpc/server";
import { getAuditEventsByResource } from "@tedix/db/queries/audit/search";
import { CmsDeprovisionReservationConflictError } from "@tedix/db/queries/cms-deprovision-operations";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { docsBuilds, docsSites } from "@tedix/db/schema-pg/tables/cms";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { sitesContractRouter } from "./sites";

// Each mock carries its module's export name, so one object can stand in for
// every mocked module.
const { mocks, partial } = vi.hoisted(() => {
	const mocks = {
		listSiteVersionProjects: vi.fn(),
		controlCmsPublishedFallback: vi.fn(async () => "generation"),
		getCmsSiteByAuthoringApp: vi.fn(),
		getCmsSiteByIdForOrganization: vi.fn(),
		getCmsSiteById: vi.fn(),
		getDocsSiteById: vi.fn(async () => null),
		setDocsSiteStatus: vi.fn(),
		loadUserTenantEditorialIdentity: vi.fn(),
		proposeCmsEditorDraft: vi.fn(),
		emitAuditEvent: vi.fn(),
		getCmsSiteBySlug: vi.fn(),
		getCmsSiteByHostname: vi.fn(),
		registerCmsSiteIfAbsent: vi.fn(),
		registerCmsSiteWithinQuota: vi.fn(),
		activateCmsSiteAfterMedia: vi.fn(),
		getAppBySlugForOrg: vi.fn(),
		isAppSlugTaken: vi.fn(async () => false),
		createApp: vi.fn(),
		getOrganizationAggregatorGateways: vi.fn(),
		purgeMcpDiscoveryCache: vi.fn(),
		purgeMcpAggregateCache: vi.fn(),
		updateCmsSiteDomain: vi.fn(),
		listCmsSitesByOrganization: vi.fn(),
		recordSiteReconciliation: vi.fn(),
		pauseCmsSiteUnlessRestoring: vi.fn(),
		restoreCmsSiteUnlessDeprovisioning: vi.fn(),
		getAppsByOrganization: vi.fn(),
		getOrganizationById: vi.fn(),
		getOrganizationFeatures: vi.fn(),
		listDocsSites: vi.fn(),
		getTenantBundleSummary: vi.fn(),
		listSlugsWithActiveTenantBundle: vi.fn(),
		getCmsDeprovisionOperationForOrganization: vi.fn(),
		getLatestSucceededCmsDeprovisionBySlug: vi.fn(),
		reserveCmsDeprovisionOperation: vi.fn(),
		recoverDeletedCmsData: vi.fn(),
		readCmsContentRows: vi.fn(),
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
		startCmsSiteRestore: vi.fn(),
	};
	const partial = async (original: () => Promise<object>) => ({
		...(await original()),
		...mocks,
	});
	return { mocks, partial };
});
vi.mock("../../services/cms-published-fallback", () => mocks);
vi.mock("../../services/cms-recovery-resources", () => mocks);
vi.mock("../../services/cms-custom-hostnames", partial);
vi.mock("../../services/cms-provider-resources", () => mocks);
vi.mock("../../services/cms-editor-proposals", () => mocks);
vi.mock("../../lib/mcp-cache-invalidation", () => mocks);
vi.mock("../audit-helpers", partial);
vi.mock("./app-discovery-cache", () => mocks);
vi.mock("@tedix/auth/descope", partial);
vi.mock("@tedix/db/queries/app-records", partial);
vi.mock("@tedix/db/queries/apps", () => mocks);
vi.mock("@tedix/db/queries/app-reference-maintenance", partial);
vi.mock("@tedix/db/queries/cms-deprovision-operations", partial);
vi.mock("@tedix/db/queries/cms-domain-claims/activation", () => mocks);
vi.mock("@tedix/db/queries/cms-domain-claims/provisioning", () => mocks);
vi.mock("@tedix/db/queries/cms-domain-claims/records", () => mocks);
vi.mock("@tedix/db/queries/cms-domain-claims/removal", () => mocks);
vi.mock("@tedix/db/queries/cms-sites/records", () => mocks);
vi.mock("@tedix/db/queries/member-memberships", () => mocks);
vi.mock("@tedix/db/queries/organizations/records", () => mocks);
vi.mock("@tedix/db/queries/organizations/features", () => mocks);
vi.mock("@tedix/db/queries/site-versions", () => mocks);
vi.mock("@tedix/db/queries/site-reconciliation", () => mocks);
vi.mock("@tedix/db/queries/tenant-bundles", () => mocks);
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
vi.mock("@tedix/db/queries/docs-sites/sites", () => mocks);

const organization = { id: "org-1", slug: "acme" };
const cmsSite = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: organization.id,
	slug: organization.slug,
	name: "Acme",
	status: "active" as const,
	canonicalUrl: "https://www.acme.test",
	customDomain: "www.acme.test",
	templateSlug: "tedix",
	config: null,
	authoringAppId: "22222222-2222-4222-8222-222222222222",
	updatedAt: "2026-01-01T00:00:00.000Z",
};
const confirmedSite = { siteId: cmsSite.id, confirmation: cmsSite.slug };
const cleanupReceipt = {
	id: cmsSite.id,
	organizationId: organization.id,
	slug: cmsSite.slug,
	authoringAppId: cmsSite.authoringAppId,
	status: "queued",
	stage: "queued",
	deleted: [],
	errors: [],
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

function client({
	platform = false,
	db = {} as BaseContext["db"],
	env = cmsResourceEnv(),
	permissions = ["apps:read", "settings:manage"],
	authType = "user",
	organizationId = organization.id,
	machineScopes = [],
}: {
	platform?: boolean;
	db?: BaseContext["db"];
	env?: CloudflareEnv;
	permissions?: string[];
	authType?: BaseContext["authType"];
	organizationId?: string | null;
	machineScopes?: readonly string[];
} = {}) {
	const context = {
		authType,
		apiKey:
			authType === "apikey"
				? { id: "test-api-key", name: "Machine", scopes: [...machineScopes] }
				: undefined,
		db,
		env,
		headers: new Headers(),
		organizationId: organizationId ?? undefined,
		user: {
			permissions,
			scope: platform ? "platform:admin" : "",
			sub: "owner-1",
		},
	} as BaseContext;
	return createRouterClient(sitesContractRouter, { context });
}

async function auditDb() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return db;
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
	mocks.getOrganizationById.mockResolvedValue(organization);
	mocks.listSiteVersionProjects.mockResolvedValue([]);
	mocks.getOrganizationFeatures.mockResolvedValue({ maxCmsSites: 5 });
	mocks.listDocsSites.mockResolvedValue([]);
	mocks.getCmsSiteBySlug.mockResolvedValue(cmsSite);
	mocks.getCmsSiteByIdForOrganization.mockResolvedValue(cmsSite);
	mocks.pauseCmsSiteUnlessRestoring.mockResolvedValue(true);
	mocks.restoreCmsSiteUnlessDeprovisioning.mockResolvedValue(true);
	mocks.listCmsSitesByOrganization.mockResolvedValue([cmsSite]);
	mocks.getAppsByOrganization.mockResolvedValue([
		{ id: cmsSite.authoringAppId, slug: "cms-acme" },
	]);
	mocks.getTenantBundleSummary.mockResolvedValue({ activeVersion: 7 });
});

it("lists docs sites even when a stored canonical URL is invalid", async () => {
	mocks.listDocsSites.mockResolvedValue(
		[
			["invalid", "not a url"],
			["custom", "https://docs.acme.test/guide"],
			["platform", "https://acme.docs.tedix.dev"],
		].map(([slug, canonicalUrl]) => ({
			id: slug,
			slug,
			title: slug,
			canonicalUrl,
			description: "",
			status: "active",
			accessMode: "public",
			updatedAt: cmsSite.updatedAt,
			activeBuildId: null,
		})),
	);

	const { sites } = await client().list({});

	const byId = new Map(sites.map((site) => [site.id, site]));
	expect(byId.get(cmsSite.id)?.customDomain).toBe(cmsSite.customDomain);
	expect(byId.get("custom")?.customDomain).toBe("docs.acme.test");
	expect(byId.get("invalid")).toMatchObject({
		url: "not a url",
		customDomain: null,
	});
	expect(byId.get("platform")?.customDomain).toBeNull();
});

describe("site lifecycle confirmation", () => {
	const archive = { ...confirmedSite, action: "archive" } as const;

	function deprovisionEnv() {
		const create = vi.fn().mockResolvedValue({ id: cmsSite.id });
		const get = vi.fn().mockRejectedValue(new Error("not found"));
		const env = {
			CMS_DEPROVISION_WORKFLOW: { create, get },
		} as unknown as CloudflareEnv;
		return { create, get, env };
	}

	it("blocks saved pages around an authorized archive and audits it once", async () => {
		await expect(client().setLifecycle(archive)).resolves.toMatchObject({
			status: "paused",
		});
		const block = [expect.anything(), cmsSite.slug, "block", "lifecycle"];
		expect(mocks.controlCmsPublishedFallback.mock.calls).toEqual([
			block,
			block,
		]);
		const [before, after] =
			mocks.controlCmsPublishedFallback.mock.invocationCallOrder;
		const [pause] = mocks.pauseCmsSiteUnlessRestoring.mock.invocationCallOrder;
		expect(before).toBeLessThan(pause!);
		expect(after).toBeGreaterThan(pause!);
		expect(mocks.pauseCmsSiteUnlessRestoring.mock.lastCall?.[1]).toMatchObject({
			organizationId: organization.id,
		});
		expect(mocks.emitAuditEvent).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: organization.id,
				actorId: "owner-1",
				actorType: "user",
				action: "site.archived",
				resourceType: "cms_site",
				resourceId: cmsSite.id,
			}),
		);
	});

	it("restores an owned docs site and audits it under its own resource type", async () => {
		const docsSite = {
			id: "33333333-3333-4333-8333-333333333333",
			orgSlug: organization.slug,
			slug: "handbook",
		};
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		mocks.getDocsSiteById.mockResolvedValueOnce(docsSite);
		mocks.setDocsSiteStatus.mockResolvedValueOnce(docsSite);
		await client().setLifecycle({
			siteId: docsSite.id,
			confirmation: docsSite.slug,
			action: "restore",
		});
		expect(mocks.setDocsSiteStatus).toHaveBeenCalledWith(expect.anything(), {
			id: docsSite.id,
			orgSlug: organization.slug,
			status: "active",
		});
		expect(mocks.emitAuditEvent).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				action: "site.restored",
				resourceType: "docs_site",
				resourceId: docsSite.id,
			}),
		);
	});

	it("rejects a wrong slug, a foreign site and a lost restore or deprovision fence", async () => {
		const api = client();
		await expect(
			api.setLifecycle({ ...archive, confirmation: "other" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		await expect(api.setLifecycle(archive)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.pauseCmsSiteUnlessRestoring).not.toHaveBeenCalled();
		mocks.pauseCmsSiteUnlessRestoring.mockResolvedValue(false);
		mocks.restoreCmsSiteUnlessDeprovisioning.mockResolvedValue(false);
		for (const action of ["archive", "restore"] as const)
			await expect(
				api.setLifecycle({ ...archive, action }),
			).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
	});

	it("starts and audits cleanup only after exact slug confirmation and a won reservation", async () => {
		const db = await auditDb();
		const { create, env } = deprovisionEnv();
		mocks.reserveCmsDeprovisionOperation
			.mockRejectedValueOnce(
				new CmsDeprovisionReservationConflictError("restore_fenced"),
			)
			.mockResolvedValue(cleanupReceipt);
		const api = client({ db, env });
		await expect(
			api.deprovision({ ...confirmedSite, confirmation: "wrong" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		await expect(api.deprovision(confirmedSite)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(create).not.toHaveBeenCalled();
		const auditRows = () =>
			getAuditEventsByResource(db, organization.id, "cms_site", cmsSite.id);
		expect(await auditRows()).toEqual([]);
		await expect(api.deprovision(confirmedSite)).resolves.toMatchObject({
			status: "queued",
			operationId: cmsSite.id,
		});
		expect(create).toHaveBeenCalledOnce();
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...cleanupReceipt,
			status: "succeeded",
		});
		await api.deprovision(confirmedSite);
		expect(await auditRows()).toMatchObject([
			{
				action: "cms_site.deprovision_requested",
				actorId: "owner-1",
				actorType: "user",
				metadata: { slug: cmsSite.slug },
			},
		]);
	});

	it("neither pauses nor reserves cleanup when the saved-page block fails", async () => {
		mocks.controlCmsPublishedFallback.mockRejectedValue(
			new Error("coordinator unavailable"),
		);
		const { create, env } = deprovisionEnv();
		const api = client({ env });
		await expect(api.setLifecycle(archive)).rejects.toThrow(
			"coordinator unavailable",
		);
		expect(mocks.pauseCmsSiteUnlessRestoring).not.toHaveBeenCalled();
		await expect(api.deprovision(confirmedSite)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
	});

	it("keeps upstream exception text out of CMS errors and logs only its topology", async () => {
		const upstreamError = new Error("private provider response", {
			cause: new TypeError("private binding detail"),
		});
		const { create, env } = deprovisionEnv();
		const api = client({ env, platform: true });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => {
			warn.mockRestore();
		});

		mocks.controlCmsPublishedFallback.mockRejectedValueOnce(upstreamError);
		await expect(api.deprovision(confirmedSite)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message:
				"Could not stop serving saved pages before cleanup, so nothing was deleted. Retry deprovision.",
		});

		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValueOnce(
			cleanupReceipt,
		);
		create.mockRejectedValueOnce(upstreamError);
		await expect(api.deprovision(confirmedSite)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Could not start durable CMS cleanup. Retry deprovision.",
		});

		mocks.getLatestSucceededCmsDeprovisionBySlug.mockResolvedValueOnce({
			...cleanupReceipt,
			status: "succeeded",
		});
		mocks.recoverDeletedCmsData.mockRejectedValueOnce(upstreamError);
		await expect(
			api.recoverDeletedCmsData({ slug: cmsSite.slug }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "CMS data recovery failed.",
		});

		mocks.readCmsContentRows.mockRejectedValueOnce(upstreamError);
		await expect(
			api.readCmsContentRows({ siteId: cmsSite.id }),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "CMS storage read failed.",
		});

		const metadata = {
			exception: { type: "Error", cause: { type: "TypeError" } },
		};
		expect(warn.mock.calls).toEqual([
			["cms_deprovision_saved_pages_block_failed", metadata],
			["cms_deprovision_workflow_failed", metadata],
			["cms_deleted_data_recovery_failed", metadata],
			["cms_storage_read_failed", metadata],
		]);
	});

	it("reuses a running cleanup and keeps its final receipt readable after site deletion", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...cleanupReceipt,
			status: "running",
		});
		const { create, get, env } = deprovisionEnv();
		const api = client({ db: await auditDb(), env });
		get.mockResolvedValue({
			status: vi.fn().mockResolvedValue({ status: "running" }),
		});
		await expect(api.deprovision(confirmedSite)).resolves.toMatchObject({
			status: "running",
			operationId: cmsSite.id,
		});
		expect(create).not.toHaveBeenCalled();
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		const succeeded = { status: "succeeded", deleted: ["durable_object"] };
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...cleanupReceipt,
			...succeeded,
		});
		await expect(
			api.getDeprovisionStatus({ siteId: cmsSite.id }),
		).resolves.toMatchObject(succeeded);
	});
});

describe("site recovery", () => {
	it("audits successful recovery and storage reads without retaining tenant content", async () => {
		const db = await auditDb();
		const api = client({ db, platform: true });
		const recoveryInput = { slug: cmsSite.slug };
		const readInput = { siteId: cmsSite.id, table: "pages" };
		mocks.getLatestSucceededCmsDeprovisionBySlug.mockResolvedValue({
			...cleanupReceipt,
			status: "succeeded",
		});
		mocks.recoverDeletedCmsData
			.mockRejectedValueOnce(new Error("provider unavailable"))
			.mockResolvedValue({
				restoredTo: cmsSite.updatedAt,
				storageState: "present",
			});
		mocks.readCmsContentRows
			.mockRejectedValueOnce(new Error("provider unavailable"))
			.mockResolvedValue({ rows: [{ body: "private tenant content" }] });
		await expect(
			api.recoverDeletedCmsData(recoveryInput),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		await expect(api.readCmsContentRows(readInput)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		const auditRows = () =>
			getAuditEventsByResource(db, organization.id, "cms_site", cmsSite.id);
		expect(await auditRows()).toEqual([]);

		await api.recoverDeletedCmsData(recoveryInput);
		await api.readCmsContentRows(readInput);
		const rows = await auditRows();
		expect(rows.map((row) => row.action).sort()).toEqual([
			"cms_site.deleted_data_recovered",
			"cms_site.storage_read",
		]);
		for (const row of rows) {
			expect(row).toMatchObject({ actorId: "owner-1", actorType: "user" });
			expect(row.metadata).toEqual({ slug: cmsSite.slug });
		}
		await api.readCmsContentRows(readInput);
		expect(
			(await auditRows()).filter(
				(row) => row.action === "cms_site.storage_read",
			),
		).toHaveLength(2);
	});

	const captureId = "33333333-3333-4333-8333-333333333333";
	const capture = { siteId: cmsSite.id, captureId };
	const confirmedCapture = { ...confirmedSite, captureId };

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

	it("scopes capture status and confirmed purge after deprovision to the owner's receipt", async () => {
		const api = client();
		mocks.purgeCmsRecoveryCapture.mockResolvedValue({
			...capture,
			status: "purged",
		});
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		await expect(api.getCmsRecoveryCapture(capture)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			api.purgeCmsRecoveryCapture(confirmedCapture),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.getCmsRecoveryCapture).not.toHaveBeenCalled();
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...cleanupReceipt,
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
			api.purgeCmsRecoveryCapture({ ...capture, confirmation: "wrong" }),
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

	it("finds an active docs build older than the newest 50, but not a missing, incomplete or foreign one", async () => {
		const db = await auditDb();
		await db.insert(organizations).values({
			...organization,
			name: "Acme",
			descopeTenantId: "acme-tenant",
		});
		const site = (id: string, slug: string) => ({
			id,
			orgSlug: organization.slug,
			slug,
			title: slug,
			description: "Fixture",
			canonicalUrl: `https://${slug}.acme.test`,
			sourceProvider: "github" as const,
			repositoryUrl: "https://github.com/example/docs.git",
			status: "active" as const,
		});
		const docsSite = site("44444444-4444-4444-8444-444444444444", "docs");
		const otherSite = site("55555555-5555-4555-8555-555555555555", "other");
		await db.insert(docsSites).values([docsSite, otherSite]);
		const build = (id: string, createdAt: string) => ({
			id,
			siteId: docsSite.id,
			status: "complete" as const,
			createdAt,
		});
		const old = "2026-01-01 00:00:00";
		await db
			.insert(docsBuilds)
			.values([
				build("old-active", old),
				{ ...build("old-failed", old), status: "failed" as const },
				{ ...build("foreign", old), siteId: otherSite.id },
				...Array.from({ length: 50 }, (_, index) =>
					build(`newer-${index}`, "2026-02-01 00:00:00"),
				),
			]);
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		const manifest = (activeBuildId: string) => {
			mocks.getDocsSiteById.mockResolvedValue({ ...docsSite, activeBuildId });
			return client({ db }).getRecoveryManifest({ siteId: docsSite.id });
		};
		const release = (state: string, identifier: string) =>
			expect.arrayContaining([
				expect.objectContaining({ kind: "release", state, identifier }),
			]);

		expect(await manifest("old-active")).toMatchObject({
			recoverable: true,
			blockers: [],
			resources: release("ready", "old-active"),
		});
		for (const id of ["missing", "old-failed", "foreign"])
			expect(await manifest(id)).toMatchObject({
				recoverable: false,
				blockers: ["Active documentation build record is missing"],
				resources: release("missing", id),
			});
	});

	it("allows only platform administrators to request media repair", async () => {
		const env = cmsResourceEnv(false);
		const input = { slug: cmsSite.slug };
		await expect(client({ env }).repairCmsMedia(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(env.CMS.fetch).not.toHaveBeenCalled();
		await client({ platform: true, env }).repairCmsMedia(input);
		const [request] = vi.mocked(env.CMS.fetch).mock.lastCall! as [Request];
		expect(request.method).toBe("POST");
		expect(request.headers.get("X-Tedix-CMS-Media-Intent")).toBe("repair");
	});
});

const newSiteInput = {
	slug: "acme-marketing",
	name: "Acme Marketing",
	templateSlug: "marketing" as const,
};

describe("CMS site registration", () => {
	const registration = {
		...newSiteInput,
		authoringAppId: cmsSite.authoringAppId,
		customDomain: "landing.tedix.dev",
	};
	it("requires a platform principal and an authoring app for this site", async () => {
		await expect(client().registerCms(registration)).rejects.toThrow(
			/Platform administrator/,
		);
		await expect(
			client({ platform: true }).registerCms(registration),
		).rejects.toThrow(/Authoring app/);
		expect(mocks.registerCmsSiteIfAbsent).not.toHaveBeenCalled();
	});
	it("registers and audits an owned site once before activating it", async () => {
		const site = {
			...cmsSite,
			...registration,
			canonicalUrl: `https://${registration.customDomain}`,
		};
		mocks.getCmsSiteBySlug.mockResolvedValueOnce(null).mockResolvedValue(site);
		mocks.getAppsByOrganization.mockResolvedValue([
			{
				id: registration.authoringAppId,
				metadata: {
					mcpConfig: {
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
		const api = client({ platform: true });
		const first = await api.registerCms(registration);
		expect(first.siteId).toBe(site.id);
		await expect(api.registerCms(registration)).resolves.toEqual(first);
		expect(mocks.registerCmsSiteIfAbsent).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: organization.id,
				authoringAppId: site.authoringAppId,
				status: "provisioning",
			}),
		);
		expect(mocks.activateCmsSiteAfterMedia).toHaveBeenCalledOnce();
		expect(mocks.emitAuditEvent).toHaveBeenCalledBefore(
			mocks.activateCmsSiteAfterMedia,
		);
		expect(mocks.emitAuditEvent).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: organization.id,
				action: "cms.site.registered",
				resourceId: site.id,
			}),
		);
	});
});

describe("CMS site creation", () => {
	const input = newSiteInput;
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

	beforeEach(() => {
		mocks.getCmsSiteBySlug.mockResolvedValue(null);
		mocks.getAppBySlugForOrg.mockResolvedValue(authoringApp);
		mocks.registerCmsSiteWithinQuota.mockResolvedValue(provisioning);
	});

	it("requires tenant settings authority before creating any resource", async () => {
		await expect(
			client({ permissions: ["apps:read"] }).createCms(input),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.createApp).not.toHaveBeenCalled();
		expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
	});

	it("audits creation once and reuses the unpublished site when retried at quota", async () => {
		const db = await auditDb();
		const { emitAuditEvent } =
			await vi.importActual<typeof import("../audit-helpers")>(
				"../audit-helpers",
			);
		mocks.emitAuditEvent.mockImplementation((_db, event) =>
			emitAuditEvent(db, event),
		);
		mocks.getCmsSiteBySlug.mockResolvedValueOnce(null).mockResolvedValue(site);
		mocks.getOrganizationFeatures.mockResolvedValue(null);
		mocks.listCmsSitesByOrganization.mockResolvedValueOnce([]);
		mocks.getAppBySlugForOrg.mockResolvedValueOnce(null);
		mocks.createApp.mockResolvedValue(authoringApp);
		mocks.activateCmsSiteAfterMedia.mockResolvedValue(site);
		mocks.getTenantBundleSummary.mockResolvedValue({ activeVersion: null });

		const env = cmsResourceEnv();
		const api = client({ env });
		const first = await api.createCms(input);
		expect(first.published).toBe(false);
		await expect(api.createCms(input)).resolves.toEqual(first);
		expect(
			await getAuditEventsByResource(db, organization.id, "cms_site", site.id),
		).toMatchObject([
			{
				actorId: "owner-1",
				actorType: "user",
				action: "cms.site.created",
				metadata: { slug: site.slug },
			},
		]);

		expect(mocks.createApp).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({ organizationId: organization.id }),
		);
		expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: organization.id,
				authoringAppId: authoringApp.id,
				status: "provisioning",
			}),
			1,
		);
		expect(mocks.activateCmsSiteAfterMedia).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			{ siteId: site.id, slug: site.slug },
		);
		const [request] = vi.mocked(env.CMS.fetch).mock.calls[0] as [Request];
		expect(request.headers.get("X-Tedix-CMS-Site-Id")).toBe(site.id);
	});

	it("rejects a foreign slug, a full quota or a mismatched app before creating resources", async () => {
		const api = client();
		mocks.getCmsSiteBySlug.mockResolvedValueOnce({
			...site,
			organizationId: "foreign-org",
		});
		await expect(api.createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		mocks.getOrganizationFeatures.mockResolvedValueOnce({ maxCmsSites: 1 });
		await expect(api.createCms(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		mocks.getAppBySlugForOrg.mockResolvedValueOnce(null);
		mocks.isAppSlugTaken.mockResolvedValueOnce(true);
		await expect(api.createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		// The app already authors a site whose slug differs from the app's own.
		mocks.getCmsSiteByAuthoringApp.mockResolvedValueOnce({
			...site,
			slug: "other",
		});
		await expect(api.createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.createApp).not.toHaveBeenCalled();
		expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
	});

	it("leaves a failed media site inactive and does not activate when deprovision wins", async () => {
		mocks.getCmsSiteBySlug
			.mockResolvedValueOnce(null)
			.mockResolvedValue(provisioning);
		const failing = cmsResourceEnv();
		vi.mocked(failing.CMS.fetch).mockResolvedValue(
			Response.json({ success: false, error: "acct-xyz" }, { status: 503 }),
		);
		await expect(
			client({ env: failing }).createCms(input),
		).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "CMS media provisioning failed; try again",
			cause: { message: "acct-xyz" },
		});
		expect(mocks.activateCmsSiteAfterMedia).not.toHaveBeenCalled();
		mocks.activateCmsSiteAfterMedia.mockResolvedValue(null);
		await expect(
			client({ env: cmsResourceEnv(false) }).createCms(input),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledOnce();
		expect(mocks.emitAuditEvent).toHaveBeenCalledOnce();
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
			mocks.registerCmsSiteWithinQuota.mockResolvedValue(null);
			const env = cmsResourceEnv();
			await expect(client({ env }).createCms(input)).rejects.toMatchObject({
				code,
			});
			expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledOnce();
			expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
			expect(env.CMS.fetch).not.toHaveBeenCalled();
		},
	);
});

it("records a duplicate hostname when two CMS sites share a host", async () => {
	const second = {
		...cmsSite,
		id: "33333333-3333-4333-8333-333333333333",
		slug: "blog",
		canonicalUrl: `${cmsSite.canonicalUrl}/blog`,
	};
	mocks.listCmsSitesByOrganization.mockResolvedValue([cmsSite, second]);
	mocks.listSlugsWithActiveTenantBundle.mockResolvedValue([
		cmsSite.slug,
		second.slug,
	]);
	await client().runReconciliation({});
	expect(mocks.recordSiteReconciliation).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			findings: [
				{
					siteId: second.id,
					slug: second.slug,
					type: "cms",
					code: "duplicate_hostname",
					severity: "error",
					detail: `Hostname is also assigned to site ${cmsSite.id}`,
				},
			],
		}),
	);
});

it("exposes version reads and checks only to platform administrators", async () => {
	await client().list();
	expect(mocks.listSiteVersionProjects).not.toHaveBeenCalled();
	await client({ platform: true }).list();
	expect(mocks.listSiteVersionProjects).toHaveBeenCalledWith(
		expect.anything(),
		organization.id,
	);
	await expect(
		client().runReconciliation({ checkVersions: true }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

describe("CMS canonical domain updates", () => {
	const customDomain = "example.tedix.dev";
	const input = { siteId: cmsSite.id, customDomain };

	it("requires platform authority, a platform hostname, an owned site and an unclaimed hostname", async () => {
		const platform = client({ platform: true });
		await expect(client().updateCmsDomain(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			platform.updateCmsDomain({ ...input, customDomain: "example.test" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		await expect(platform.updateCmsDomain(input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		mocks.getCmsSiteByHostname.mockResolvedValueOnce({
			...cmsSite,
			id: "other",
		});
		await expect(platform.updateCmsDomain(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.updateCmsSiteDomain).not.toHaveBeenCalled();
	});
	it("writes the owned site's domain and canonical URL together", async () => {
		const canonicalUrl = "https://example.tedix.dev";
		mocks.updateCmsSiteDomain.mockResolvedValue({
			...cmsSite,
			customDomain,
			canonicalUrl,
		});
		await client({ platform: true }).updateCmsDomain(input);
		expect(mocks.updateCmsSiteDomain).toHaveBeenCalledWith(expect.anything(), {
			id: cmsSite.id,
			organizationId: organization.id,
			customDomain,
			canonicalUrl,
		});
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
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
	const provisioning = { ...claim, status: "provisioning" as const };
	const apex = "acme.test";
	const apexSite = { ...cmsSite, customDomain: apex };
	const primaryApex = {
		...claim,
		hostname: apex,
		status: "active" as const,
		providerHostnameId: "provider-apex",
	};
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
	const bound = { ...claim, providerHostnameId: provider.id };
	const active = { ...bound, status: "active" as const };
	let api: ReturnType<typeof client>;

	beforeEach(() => {
		api = client();
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: true });
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([]);
		mocks.getCmsDomainClaimForSite.mockResolvedValue(claim);
		mocks.reserveCmsDomainClaim.mockResolvedValue(claim);
		mocks.beginCmsDomainProvisioning.mockResolvedValue(provisioning);
		mocks.finishCmsDomainProvisioning.mockResolvedValue(bound);
		mocks.activateCmsDomainClaim.mockResolvedValue(active);
		mocks.beginRemovingCmsDomainClaim.mockResolvedValue({
			...bound,
			status: "removing",
		});
		mocks.removeCmsDomainClaim.mockResolvedValue(true);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(false);
		mocks.findCmsCustomHostname.mockResolvedValue(null);
		mocks.getCmsCustomHostname.mockResolvedValue(provider);
		mocks.createCmsCustomHostname.mockResolvedValue(provider);
		mocks.deleteCmsCustomHostname.mockResolvedValue(true);
	});

	it("reports unavailable provisioning when CMS hostname bindings are unset", async () => {
		await expect(
			client({ env: {} as CloudflareEnv }).beginCmsDomain(domainInput),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "CMS custom-domain provisioning is not configured",
		});
		expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("requires content administration, the entitlement and an owned site", async () => {
		await expect(
			client({ permissions: ["apps:read"] }).beginCmsDomain(domainInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: false });
		await expect(api.beginCmsDomain(domainInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: true });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(null);
		await expect(api.beginCmsDomain(domainInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(api.verifyCmsDomain(claimInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(api.removeCmsDomain(claimInput)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.getCmsDomainClaimForSite).not.toHaveBeenCalled();
		expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
		expect(mocks.beginRemovingCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("requires a single verified claim even for an already routed hostname", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue({
			...cmsSite,
			customDomain: hostname,
		});
		const first = await api.beginCmsDomain({
			...domainInput,
			hostname: " BLOG.ACME.TEST. ",
		});
		expect(first).toMatchObject({ claimId, hostname, status: "pending" });
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([claim]);
		await expect(api.beginCmsDomain(domainInput)).resolves.toEqual(first);
		await expect(
			api.beginCmsDomain({ siteId: cmsSite.id, hostname: "other.acme.test" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.reserveCmsDomainClaim).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				siteId: cmsSite.id,
				organizationId: organization.id,
				hostname,
			}),
		);
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
	});

	it("keeps a subdomain pending until TXT and its direct CNAME point to the owned site", async () => {
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.verifyCmsDnsTarget).not.toHaveBeenCalled();
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.verifyCmsDnsTarget).toHaveBeenCalledWith(
			hostname,
			"acme.cms.tedix.dev",
		);
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("provisions a fresh pending flattened apex and waits for SSL", async () => {
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		mocks.getCmsCustomHostname.mockResolvedValueOnce({
			...provider,
			ssl: { status: "pending_validation" },
		});
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
			sslStatus: "pending_validation",
		});
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
		mocks.getCmsDomainClaimForSite.mockResolvedValue(bound);
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "active",
		});
		expect(mocks.activateCmsDomainClaim.mock.lastCall?.[1]).toEqual(claimKey);
		expect(mocks.createCmsCustomHostname).toHaveBeenCalledOnce();
	});

	it("creates once while another verifier holds the lease, then retries a stale claim", async () => {
		const leaseAt = "2026-09-26T20:00:00.000Z";
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsTarget.mockResolvedValue(true);
		mocks.beginCmsDomainProvisioning
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ ...provisioning, updatedAt: leaseAt });
		mocks.getCmsDomainClaimForSite
			.mockResolvedValueOnce(claim)
			.mockResolvedValue(provisioning);
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			claimId,
			status: "provisioning",
		});
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.finishCmsDomainProvisioning).not.toHaveBeenCalled();
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "active",
		});
		expect(mocks.finishCmsDomainProvisioning.mock.lastCall?.[1]).toEqual({
			...claimKey,
			providerHostnameId: provider.id,
			provisioningStartedAt: leaseAt,
		});
	});

	it("takes the provisioning lease and keeps the claim until exact provider deletion succeeds", async () => {
		mocks.getCmsDomainClaimForSite.mockResolvedValue(provisioning);
		mocks.beginRemovingCmsDomainClaim
			.mockResolvedValueOnce(null)
			.mockResolvedValue({ ...claim, status: "removing_provisioning" });
		await expect(api.removeCmsDomain(claimInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.removeCmsDomainClaim).not.toHaveBeenCalled();
		mocks.findCmsCustomHostname.mockResolvedValue(provider);
		mocks.deleteCmsCustomHostname.mockRejectedValueOnce(
			new Error("Cloudflare unavailable"),
		);
		await expect(api.removeCmsDomain(claimInput)).rejects.toThrow(
			"Cloudflare unavailable",
		);
		expect(mocks.removeCmsDomainClaim).not.toHaveBeenCalled();
		await expect(api.removeCmsDomain(claimInput)).resolves.toEqual({
			removed: true,
		});
		expect(mocks.findCmsCustomHostname.mock.lastCall?.[1]).toBe(hostname);
		expect(mocks.deleteCmsCustomHostname.mock.lastCall?.slice(1)).toEqual([
			provider.id,
			hostname,
		]);
		expect(mocks.removeCmsDomainClaim).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			claimKey,
		);
	});

	it("finishes replacement cleanup only while the verified claim is the site's hostname", async () => {
		const routed = { ...cmsSite, customDomain: hostname };
		mocks.getCmsSiteByIdForOrganization
			.mockResolvedValueOnce(routed)
			.mockResolvedValueOnce({ ...cmsSite, customDomain: "new.acme.test" })
			.mockResolvedValue(routed);
		const old = {
			...claim,
			id: "55555555-5555-4555-8555-555555555555",
			hostname: "old.acme.test",
			providerHostnameId: "provider-old",
			status: "active" as const,
		};
		mocks.getCmsDomainClaimForSite.mockResolvedValue(active);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([active, old]);
		mocks.beginRemovingReplacedCmsDomainClaim.mockResolvedValue({
			...old,
			status: "removing",
		});
		await expect(api.verifyCmsDomain(claimInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.beginRemovingReplacedCmsDomainClaim).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
		await api.verifyCmsDomain(claimInput);
		expect(mocks.deleteCmsCustomHostname.mock.lastCall?.slice(1)).toEqual([
			old.providerHostnameId,
			old.hostname,
		]);
		expect(mocks.removeCmsDomainClaim.mock.lastCall?.[1]).toEqual({
			...claimKey,
			id: old.id,
		});
	});

	it.each(["tedix.dev", "blog.tedix.tech"])(
		"keeps %s on platform routing without a claim",
		async (customDomain) => {
			mocks.getCmsSiteByIdForOrganization.mockResolvedValue({
				...cmsSite,
				customDomain,
			});
			await expect(api.beginCmsDomain(domainInput)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(api.removeCmsDomain(claimInput)).rejects.toMatchObject({
				code: "CONFLICT",
			});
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
		await api.removeCmsDomain(claimInput);
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
	});

	it("reserves a separate www claim only for the site's verified apex", async () => {
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(apexSite);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([primaryApex]);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		mocks.reserveCmsDomainClaim.mockResolvedValue(alias);
		await expect(
			api.beginCmsDomain({
				...domainInput,
				hostname: alias.hostname,
				redirectToApex: true,
			}),
		).resolves.toMatchObject({ hostname: alias.hostname, status: "pending" });
		expect(mocks.reserveCmsDomainClaim).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ hostname: alias.hostname, kind: "www_alias" }),
		);
		await expect(
			api.beginCmsDomain({
				...domainInput,
				hostname: "www.other.test",
				redirectToApex: true,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("activates a www alias only after its own CNAME, without replacing the canonical claim", async () => {
		const boundAlias = { ...alias, providerHostnameId: provider.id };
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(apexSite);
		mocks.getCmsDomainClaimForSite
			.mockResolvedValueOnce(alias)
			.mockResolvedValue(boundAlias);
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		await expect(api.verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		mocks.verifyCmsDnsTarget.mockResolvedValue(true);
		mocks.getCmsCustomHostname.mockResolvedValue({
			...provider,
			hostname: alias.hostname,
		});
		mocks.activateCmsWwwAliasClaim.mockResolvedValue({
			...boundAlias,
			status: "active",
		});
		await api.verifyCmsDomain(claimInput);
		expect(mocks.activateCmsWwwAliasClaim).toHaveBeenCalled();
		expect(mocks.activateCmsDomainClaim).not.toHaveBeenCalled();
		expect(mocks.beginRemovingReplacedCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("removes the www provider before removing its apex claim", async () => {
		const activeAlias = {
			...alias,
			id: "55555555-5555-4555-8555-555555555555",
			status: "active" as const,
			providerHostnameId: "provider-www",
		};
		mocks.getCmsDomainClaimForSite.mockResolvedValue(primaryApex);
		mocks.listCmsDomainClaimsForSite.mockResolvedValue([
			primaryApex,
			activeAlias,
		]);
		mocks.beginRemovingCmsDomainClaim
			.mockResolvedValueOnce({ ...activeAlias, status: "removing" })
			.mockResolvedValueOnce({ ...primaryApex, status: "removing" });
		await api.removeCmsDomain(claimInput);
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
		mocks.loadUserTenantEditorialIdentity.mockResolvedValue({
			roles: ["editor"],
		});
		mocks.proposeCmsEditorDraft.mockResolvedValue({
			invocationId: input.draft.invocationId,
			entryId: input.draft.entryId,
			locale: input.draft.locale,
			baseRevision: input.draft.baseRevision,
			values: { title: "Proposed title" },
		});
		await client({
			permissions: [],
			organizationId: null,
		}).proposeCmsEditorDraft(input);
		expect(
			mocks.loadUserTenantEditorialIdentity.mock.lastCall?.slice(1),
		).toEqual(["owner-1", "customer-editorial-tenant"]);
		expect(mocks.proposeCmsEditorDraft.mock.lastCall?.slice(1)).toEqual([
			organization.id,
			input,
			"owner-1",
		]);
		expect(mocks.emitAuditEvent).toHaveBeenCalledOnce();
		const [, event] = mocks.emitAuditEvent.mock.lastCall!;
		expect(event).toMatchObject({
			organizationId: cmsSite.organizationId,
			actorId: "owner-1",
			resourceId: cmsSite.id,
		});
		expect(JSON.stringify(event)).not.toContain(input.draft.fields.title);
	});
	it("rejects revoked or viewer membership even with OS permissions, and inactive sites", async () => {
		const api = client();
		mocks.getCmsSiteById.mockResolvedValue({
			...cmsSite,
			config: { blog: { authDescopeTenantId: "another-tenant" } },
		});
		await expect(api.proposeCmsEditorDraft(input)).rejects.toThrow(
			"editorial membership",
		);
		mocks.getCmsSiteById.mockResolvedValue(cmsSite);
		mocks.getOrganizationById.mockResolvedValue({
			...organization,
			descopeTenantId: "owner-tenant",
		});
		mocks.loadUserTenantEditorialIdentity.mockResolvedValue({
			roles: ["viewer"],
		});
		await expect(api.proposeCmsEditorDraft(input)).rejects.toThrow(
			"editorial membership",
		);
		mocks.getCmsSiteById.mockResolvedValue({ ...cmsSite, status: "paused" });
		await expect(api.proposeCmsEditorDraft(input)).rejects.toThrow(
			"unavailable",
		);
		expect(mocks.proposeCmsEditorDraft).not.toHaveBeenCalled();
	});
	it.each([
		["service-binding", []],
		["m2m", []],
		["tedi", []],
		["apikey", ["mcp:content.write"]],
	] as const)(
		"rejects %s identities before site reads",
		async (authType, machineScopes) => {
			await expect(
				client({
					authType,
					machineScopes,
					organizationId: null,
				}).proposeCmsEditorDraft(input),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.getCmsSiteById).not.toHaveBeenCalled();
		},
	);
});
