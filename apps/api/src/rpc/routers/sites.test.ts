import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { getAuditEventsByResource } from "@tedix/db/queries/audit";
import { CmsDeprovisionReservationConflictError } from "@tedix/db/queries/cms-deprovision-operations";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { sitesContractRouter } from "./sites";

// Each mock carries its module's export name, so one object can stand in for
// every mocked module.
const { mocks, partial } = vi.hoisted(() => {
	const mocks = {
		listSiteVersionProjects: vi.fn(),
		controlCmsPublishedFallback: vi.fn(async () => "generation"),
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
		getAppBySlug: vi.fn(),
		createApp: vi.fn(),
		getOrganizationAggregatorGateways: vi.fn(),
		purgeMcpDiscoveryCache: vi.fn(),
		purgeMcpAggregateCache: vi.fn(),
		updateCmsSiteDomain: vi.fn(),
		listCmsSitesByOrganization: vi.fn(),
		pauseCmsSiteUnlessRestoring: vi.fn(),
		restoreCmsSiteUnlessDeprovisioning: vi.fn(),
		getAppsByOrganization: vi.fn(),
		getOrganizationById: vi.fn(),
		getOrganizationFeatures: vi.fn(),
		listDocsSites: vi.fn(),
		getTenantBundleSummary: vi.fn(),
		getCmsDeprovisionOperationForOrganization: vi.fn(),
		reserveCmsDeprovisionOperation: vi.fn(),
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
vi.mock("../../lib/mcp-subscriptions", () => mocks);
vi.mock("../audit-helpers", partial);
vi.mock("./app-discovery-cache", () => mocks);
vi.mock("@tedix/auth/descope", partial);
vi.mock("@tedix/db/queries/app-records", partial);
vi.mock("@tedix/db/queries/apps", () => mocks);
vi.mock("@tedix/db/queries/cms-deprovision-operations", partial);
vi.mock("@tedix/db/queries/cms-domain-claims", () => mocks);
vi.mock("@tedix/db/queries/cms-sites", () => mocks);
vi.mock("@tedix/db/queries/member-memberships", () => mocks);
vi.mock("@tedix/db/queries/organizations", () => mocks);
vi.mock("@tedix/db/queries/site-versions", () => mocks);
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
vi.mock("@tedix/db/queries/docs-sites/sites", () => ({
	getDocsSiteById: mocks.getDocsSiteById,
	listDocsSites: mocks.listDocsSites,
	setDocsSiteStatus: mocks.setDocsSiteStatus,
}));

const organization = { id: "org-1", slug: "acme" };
const cmsSite = {
	id: "11111111-1111-4111-8111-111111111111",
	organizationId: "org-1",
	slug: "acme",
	name: "Acme",
	status: "active" as const,
	canonicalUrl: "https://www.acme.test",
	customDomain: "www.acme.test",
	templateSlug: "tedix",
	config: null,
	authoringAppId: "22222222-2222-4222-8222-222222222222",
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
		user: {
			permissions,
			scope: platform ? "platform:admin" : "",
			sub: "owner-1",
		},
	} as BaseContext;
	return createRouterClient(sitesContractRouter, { context });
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
	const docsSite = {
		description: "",
		status: "active",
		accessMode: "public",
		updatedAt: cmsSite.updatedAt,
		activeBuildId: null,
	};
	mocks.listDocsSites.mockResolvedValue([
		{
			...docsSite,
			id: "invalid-docs",
			slug: "invalid",
			title: "Invalid URL",
			canonicalUrl: "not a url",
		},
		{
			...docsSite,
			id: "custom-docs",
			slug: "custom",
			title: "Custom domain",
			canonicalUrl: "https://docs.acme.test/guide",
		},
		{
			...docsSite,
			id: "platform-docs",
			slug: "platform",
			title: "Platform domain",
			canonicalUrl: "https://acme.docs.tedix.dev",
		},
	]);

	const { sites } = await client().list({});

	expect(sites).toMatchObject([
		{ id: cmsSite.id, customDomain: cmsSite.customDomain },
		{ id: "custom-docs", customDomain: "docs.acme.test" },
		{ id: "invalid-docs", url: "not a url", customDomain: null },
		{ id: "platform-docs", customDomain: null },
	]);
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

	it("blocks saved pages before and after an authorized archive", async () => {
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
	});

	it.each([
		["cms_site", "archive", "site.archived"],
		["cms_site", "restore", "site.restored"],
		["docs_site", "archive", "site.archived"],
		["docs_site", "restore", "site.restored"],
	] as const)(
		"writes one audit event for %s %s",
		async (resourceType, action, event) => {
			const docsSite = {
				id: "33333333-3333-4333-8333-333333333333",
				orgSlug: organization.slug,
				slug: "handbook",
			};
			const site = resourceType === "cms_site" ? cmsSite : docsSite;
			if (resourceType === "docs_site") {
				mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
				mocks.getDocsSiteById.mockResolvedValueOnce(docsSite);
				mocks.setDocsSiteStatus.mockResolvedValueOnce(docsSite);
			}

			await client().setLifecycle({
				siteId: site.id,
				confirmation: site.slug,
				action,
			});

			expect(mocks.emitAuditEvent).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				{
					organizationId: organization.id,
					actorId: "owner-1",
					actorType: "user",
					action: event,
					resourceType,
					resourceId: site.id,
					metadata: { slug: site.slug },
				},
			);
		},
	);

	it("rejects a wrong slug, a foreign site and a lost restore or deprovision fence", async () => {
		await expect(
			client().setLifecycle({ ...archive, confirmation: "other" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		await expect(client().setLifecycle(archive)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.pauseCmsSiteUnlessRestoring).not.toHaveBeenCalled();
		mocks.pauseCmsSiteUnlessRestoring.mockResolvedValue(false);
		mocks.restoreCmsSiteUnlessDeprovisioning.mockResolvedValue(false);
		for (const action of ["archive", "restore"] as const)
			await expect(
				client().setLifecycle({ ...archive, action }),
			).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
	});

	it("starts cleanup only after exact slug confirmation and a won reservation", async () => {
		const { create, env } = deprovisionEnv();
		mocks.reserveCmsDeprovisionOperation
			.mockRejectedValueOnce(
				new CmsDeprovisionReservationConflictError("restore_fenced"),
			)
			.mockResolvedValue(queuedReceipt);
		const api = client(false, env);
		await expect(
			api.deprovision({ ...deprovision, confirmation: "wrong" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		await expect(api.deprovision(deprovision)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(create).not.toHaveBeenCalled();
		await expect(api.deprovision(deprovision)).resolves.toMatchObject({
			status: "queued",
			operationId: cmsSite.id,
		});
		expect(create).toHaveBeenCalledOnce();
	});

	it("neither pauses nor reserves cleanup when the saved-page block fails", async () => {
		mocks.controlCmsPublishedFallback.mockRejectedValue(
			new Error("coordinator unavailable"),
		);
		const { create, env } = deprovisionEnv();
		const api = client(false, env);
		await expect(api.setLifecycle(archive)).rejects.toThrow(
			"coordinator unavailable",
		);
		expect(mocks.pauseCmsSiteUnlessRestoring).not.toHaveBeenCalled();
		await expect(api.deprovision(deprovision)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
		expect(mocks.reserveCmsDeprovisionOperation).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
	});

	it("reuses a running cleanup and keeps its final receipt readable after site deletion", async () => {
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
		const succeeded = { status: "succeeded", deleted: ["durable_object"] };
		mocks.getCmsDeprovisionOperationForOrganization.mockResolvedValue({
			...queuedReceipt,
			...succeeded,
		});
		await expect(
			client(false, env).getDeprovisionStatus({ siteId: cmsSite.id }),
		).resolves.toMatchObject(succeeded);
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
	customDomain: "landing.tedix.dev",
};

describe("CMS site registration", () => {
	it("requires a platform principal and an authoring app for this site", async () => {
		await expect(client().registerCms(registration)).rejects.toThrow(
			/Platform administrator/,
		);
		await expect(client(true).registerCms(registration)).rejects.toThrow(
			/Authoring app/,
		);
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
		const api = client(true);
		const first = await api.registerCms(registration);
		await expect(api.registerCms(registration)).resolves.toEqual(first);
		expect(mocks.registerCmsSiteIfAbsent.mock.lastCall?.[1]).toMatchObject({
			organizationId: organization.id,
			authoringAppId: site.authoringAppId,
			status: "provisioning",
		});
		expect(mocks.activateCmsSiteAfterMedia).toHaveBeenCalledOnce();
		expect(mocks.emitAuditEvent).toHaveBeenCalledBefore(
			mocks.activateCmsSiteAfterMedia,
		);
		expect(mocks.emitAuditEvent).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			{
				organizationId: organization.id,
				actorId: "owner-1",
				actorType: "user",
				action: "cms.site.registered",
				resourceType: "cms_site",
				resourceId: site.id,
				metadata: { slug: site.slug },
			},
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

	it("audits creation once and reuses the unpublished site when retried at quota", async ({
		onTestFinished,
	}) => {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(auditEvents));
		const db = createDbClient(createD1Facade(sqlite));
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
		mocks.getAppBySlug
			.mockResolvedValueOnce(null)
			.mockResolvedValue(authoringApp);
		mocks.createApp.mockResolvedValue(authoringApp);
		mocks.registerCmsSiteWithinQuota.mockResolvedValue(provisioning);
		mocks.activateCmsSiteAfterMedia.mockResolvedValue(site);
		mocks.getTenantBundleSummary.mockResolvedValue({ activeVersion: null });

		const env = cmsResourceEnv();
		const api = client(false, env);
		const first = await api.createCms(input);
		expect(first.published).toBe(false);
		const readAudit = () =>
			getAuditEventsByResource(db, organization.id, "cms_site", site.id);
		const rows = await readAudit();
		expect(rows).toMatchObject([
			{
				actorId: "owner-1",
				actorType: "user",
				action: "cms.site.created",
				metadata: { slug: site.slug },
			},
		]);
		await expect(api.createCms(input)).resolves.toEqual(first);
		expect(await readAudit()).toEqual(rows);

		expect(mocks.createApp).toHaveBeenCalledOnce();
		expect(mocks.createApp.mock.lastCall?.[1]).toMatchObject({
			organizationId: organization.id,
		});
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
			siteIdentity,
		);
		const [request] = vi.mocked(env.CMS.fetch).mock.calls[0] as [Request];
		expect(request.headers.get("X-Tedix-CMS-Site-Id")).toBe(site.id);
	});

	it("rejects a foreign slug, a full quota or a mismatched app before creating resources", async () => {
		const api = client();
		mocks.getCmsSiteBySlug
			.mockResolvedValueOnce({ ...site, organizationId: "foreign-org" })
			.mockResolvedValue(null);
		await expect(api.createCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		mocks.getOrganizationFeatures.mockResolvedValueOnce({ maxCmsSites: 1 });
		await expect(api.createCms(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.getAppBySlug).not.toHaveBeenCalled();
		const otherTarget = {
			...authoringApp.metadata.mcpConfig,
			connectionLabel: "other",
		};
		for (const app of [
			{ ...authoringApp, organizationId: "foreign-org" },
			{ ...authoringApp, metadata: { mcpConfig: otherTarget } },
		]) {
			mocks.getAppBySlug.mockResolvedValueOnce(app);
			await expect(api.createCms(input)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		}
		expect(mocks.createApp).not.toHaveBeenCalled();
		expect(mocks.registerCmsSiteWithinQuota).not.toHaveBeenCalled();
	});

	it("leaves a failed media site inactive and does not activate when deprovision wins", async () => {
		mocks.getCmsSiteBySlug
			.mockResolvedValueOnce(null)
			.mockResolvedValue(provisioning);
		mocks.getAppBySlug.mockResolvedValue(authoringApp);
		mocks.registerCmsSiteWithinQuota.mockResolvedValue(provisioning);
		const failing = cmsResourceEnv();
		vi.mocked(failing.CMS.fetch).mockResolvedValue(
			Response.json({ success: false, error: "acct-xyz" }, { status: 503 }),
		);
		await expect(client(false, failing).createCms(input)).rejects.toMatchObject(
			{
				code: "BAD_GATEWAY",
				message: "CMS media provisioning failed; try again",
				cause: { message: "acct-xyz" },
			},
		);
		expect(mocks.registerCmsSiteWithinQuota).toHaveBeenCalledOnce();
		expect(mocks.activateCmsSiteAfterMedia).not.toHaveBeenCalled();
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
		expect(mocks.emitAuditEvent).toHaveBeenCalledOnce();
	});

	it("hides provider details when retrying creation of an active site", async () => {
		mocks.getCmsSiteBySlug.mockResolvedValue(site);
		mocks.getAppBySlug.mockResolvedValue(authoringApp);
		const env = cmsResourceEnv();
		const cause = new Error("acct-xyz");
		vi.mocked(env.CMS.fetch).mockRejectedValue(cause);

		await expect(client(false, env).createCms(input)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "CMS media provisioning failed; try again",
			cause,
		});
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
			expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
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

describe("CMS canonical domain updates", () => {
	const customDomain = "example.tedix.dev";
	const input = { siteId: cmsSite.id, customDomain };

	it("requires platform authority, a platform hostname, an owned site and an unclaimed hostname", async () => {
		await expect(client().updateCmsDomain(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			client(true).updateCmsDomain({ ...input, customDomain: "example.test" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getCmsSiteByIdForOrganization.mockResolvedValueOnce(null);
		await expect(client(true).updateCmsDomain(input)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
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
		const canonicalUrl = "https://example.tedix.dev";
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
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(false);
		mocks.findCmsCustomHostname.mockResolvedValue(null);
		mocks.getCmsCustomHostname.mockResolvedValue(provider);
		mocks.createCmsCustomHostname.mockResolvedValue(provider);
		mocks.deleteCmsCustomHostname.mockResolvedValue(true);
	});

	it("reports unavailable provisioning when CMS hostname bindings are unset", async () => {
		await expect(
			client(false, {} as CloudflareEnv).beginCmsDomain(domainInput),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "CMS custom-domain provisioning is not configured",
		});
		expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
	});

	it("requires content administration, the entitlement and an owned site", async () => {
		await expect(
			client(false, cmsResourceEnv(), ["apps:read"]).beginCmsDomain(
				domainInput,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: false });
		await expect(client().beginCmsDomain(domainInput)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.reserveCmsDomainClaim).not.toHaveBeenCalled();
		mocks.getOrganizationFeatures.mockResolvedValue({ customDomain: true });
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
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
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

	it("provisions a fresh pending flattened apex and waits for SSL", async () => {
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
		expect(mocks.activateCmsDomainClaim.mock.lastCall?.[1]).toEqual(claimKey);
		expect(mocks.createCmsCustomHostname).toHaveBeenCalledOnce();
		expect(mocks.finishCmsDomainProvisioning.mock.lastCall?.[1]).toEqual({
			...claimKey,
			providerHostnameId: provider.id,
			provisioningStartedAt: claim.updatedAt,
		});
	});

	it("creates once while another verifier holds the lease, then retries a stale claim", async () => {
		const leaseAt = "2026-09-26T20:00:00.000Z";
		const provisioning = { ...claim, status: "provisioning" };
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsTarget.mockResolvedValue(true);
		mocks.beginCmsDomainProvisioning
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ ...provisioning, updatedAt: leaseAt });
		mocks.getCmsDomainClaimForSite
			.mockResolvedValueOnce(claim)
			.mockResolvedValueOnce(provisioning)
			.mockResolvedValueOnce(provisioning);
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			claimId,
			status: "provisioning",
		});
		expect(mocks.createCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.finishCmsDomainProvisioning).not.toHaveBeenCalled();
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
			status: "active",
		});
		expect(mocks.finishCmsDomainProvisioning.mock.lastCall?.[1]).toEqual({
			...claimKey,
			providerHostnameId: provider.id,
			provisioningStartedAt: leaseAt,
		});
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

	it("removes a provisioning hostname only after taking its lease, by exact lookup", async () => {
		mocks.getCmsDomainClaimForSite.mockResolvedValue({
			...claim,
			status: "provisioning",
		});
		mocks.beginRemovingCmsDomainClaim
			.mockResolvedValueOnce(null)
			.mockResolvedValue({ ...claim, status: "removing_provisioning" });
		await expect(client().removeCmsDomain(claimInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.findCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
		expect(mocks.removeCmsDomainClaim).not.toHaveBeenCalled();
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
		await expect(client().verifyCmsDomain(claimInput)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.beginRemovingReplacedCmsDomainClaim).not.toHaveBeenCalled();
		expect(mocks.deleteCmsCustomHostname).not.toHaveBeenCalled();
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

	it.each(["tedix.dev", "www.tedix.dev", "tedix.tech", "blog.tedix.tech"])(
		"keeps %s on platform routing without a claim",
		async (customDomain) => {
			mocks.getCmsSiteByIdForOrganization.mockResolvedValue({
				...cmsSite,
				customDomain,
			});
			await expect(client().beginCmsDomain(domainInput)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(client().removeCmsDomain(claimInput)).rejects.toMatchObject({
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

	it("activates a www alias only after its own CNAME, without replacing the canonical claim", async () => {
		const boundAlias = { ...alias, providerHostnameId: provider.id };
		mocks.getCmsSiteByIdForOrganization.mockResolvedValue(apexSite);
		mocks.getCmsDomainClaimForSite
			.mockResolvedValueOnce(alias)
			.mockResolvedValue(boundAlias);
		mocks.verifyCmsDnsChallenge.mockResolvedValue(true);
		mocks.verifyCmsDnsZoneApex.mockResolvedValue(true);
		await expect(client().verifyCmsDomain(claimInput)).resolves.toMatchObject({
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
		await client(false, undefined, [], "user", null).proposeCmsEditorDraft(
			input,
		);
		expect(
			mocks.loadUserTenantEditorialIdentity.mock.lastCall?.slice(1),
		).toEqual(["owner-1", "customer-editorial-tenant"]);
		expect(mocks.proposeCmsEditorDraft.mock.lastCall?.slice(1)).toEqual([
			organization.id,
			input,
			"owner-1",
		]);
		expect(mocks.emitAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: "org-1",
				actorId: "owner-1",
				actorType: "user",
				resourceId: cmsSite.id,
			}),
		);
		expect(JSON.stringify(mocks.emitAuditEvent.mock.calls)).not.toContain(
			"Draft title",
		);
	});
	it("rejects revoked or viewer membership even with OS permissions, and inactive sites", async () => {
		mocks.getCmsSiteById.mockResolvedValue({
			...cmsSite,
			config: { blog: { authDescopeTenantId: "another-tenant" } },
		});
		await expect(client().proposeCmsEditorDraft(input)).rejects.toThrow(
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
		await expect(client().proposeCmsEditorDraft(input)).rejects.toThrow(
			"editorial membership",
		);
		mocks.getCmsSiteById.mockResolvedValue({ ...cmsSite, status: "paused" });
		await expect(client().proposeCmsEditorDraft(input)).rejects.toThrow(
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
		"rejects %s identities before site reads or inference",
		async (authType, scopes) => {
			await expect(
				client(false, undefined, [], authType, null, [
					...scopes,
				]).proposeCmsEditorDraft(input),
			).rejects.toThrow();
			expect(mocks.getCmsSiteById).not.toHaveBeenCalled();
			expect(mocks.proposeCmsEditorDraft).not.toHaveBeenCalled();
		},
	);
});
