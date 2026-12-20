import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("cloudflare:workers", () => ({ WorkflowEntrypoint: class {} }));
vi.mock("cloudflare:workflows", () => ({
	NonRetryableError: class NonRetryableError extends Error {},
}));

const mocks = vi.hoisted(() => ({
	createDb: vi.fn(),
	fallbackControl: vi.fn(async () => "generation"),
	getOperation: vi.fn(),
	updateOperation: vi.fn(),
	completeOperation: vi.fn(),
	getSite: vi.fn(),
	setSiteStatus: vi.fn(),
	getApps: vi.fn(),
	listClaims: vi.fn(),
	beginRemovingClaim: vi.fn(),
	removeClaim: vi.fn(),
	findHostname: vi.fn(),
	deleteHostname: vi.fn(),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: mocks.createDb }));
vi.mock("../services/cms-published-fallback", () => ({
	controlCmsPublishedFallback: mocks.fallbackControl,
}));
vi.mock("@tedix/db/queries/cms-deprovision-operations", () => ({
	getCmsDeprovisionOperation: mocks.getOperation,
	updateCmsDeprovisionOperation: mocks.updateOperation,
	completeCmsDeprovisionOperation: mocks.completeOperation,
}));
vi.mock("@tedix/db/queries/cms-sites/records", () => ({
	getCmsSiteByIdForOrganization: mocks.getSite,
	setCmsSiteStatus: mocks.setSiteStatus,
}));
vi.mock("@tedix/db/queries/cms-domain-claims/records", () => ({
	listCmsDomainClaimsForSite: mocks.listClaims,
}));
vi.mock("@tedix/db/queries/cms-domain-claims/removal", () => ({
	beginRemovingCmsDomainClaim: mocks.beginRemovingClaim,
	removeCmsDomainClaim: mocks.removeClaim,
}));
vi.mock("../services/cms-custom-hostnames", async (importOriginal) => ({
	isPlatformHostname: (
		await importOriginal<typeof import("../services/cms-custom-hostnames")>()
	).isPlatformHostname,
	findCmsCustomHostname: mocks.findHostname,
	deleteCmsCustomHostname: mocks.deleteHostname,
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppsByOrganization: mocks.getApps,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	deleteApp: vi.fn(),
	getAppMetadataJson: vi.fn(),
	updateApp: vi.fn(),
}));

import { CmsDeprovisionWorkflow } from "./cms-deprovision-workflow";

const siteId = "11111111-1111-4111-8111-111111111111";
const organizationId = "org-1";
const site = {
	id: siteId,
	slug: "acme",
	authoringAppId: null,
};
const receipt = { ...site, organizationId, status: "queued" };
const hostname = "blog.example.com";
const completeProviderResult = {
	success: true,
	deletedDurableObjectData: true,
	deletedMediaBucket: true,
	deletedBundles: true,
	deletedSiteBuilderObjects: 0,
	deletedSandbox: true,
};

function harness(cmsResponse = Response.json(completeProviderResult)) {
	const fetch = vi.fn().mockResolvedValue(cmsResponse);
	const workflow = new CmsDeprovisionWorkflow(
		{} as ExecutionContext,
		{} as CloudflareEnv,
	);
	(workflow as unknown as { env: CloudflareEnv }).env = {
		DB: {},
		CMS: { fetch },
		PLATFORM_SERVICE_TOKEN: "test",
	} as unknown as CloudflareEnv;
	const step = {
		do: (_name: string, _options: unknown, callback: () => Promise<unknown>) =>
			callback(),
	};
	const event = { instanceId: siteId, payload: { siteId, organizationId } };
	return { run: () => workflow.run(event as never, step as never), fetch };
}

function withOwnedHostname() {
	const claim = {
		id: "claim-a",
		organizationId,
		siteId,
		hostname,
		providerHostnameId: "provider-a",
		status: "active",
	};
	mocks.getSite.mockResolvedValue({ ...site, customDomain: hostname });
	mocks.listClaims.mockResolvedValue([claim]);
	mocks.beginRemovingClaim.mockResolvedValue({ ...claim, status: "removing" });
	return claim;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDb.mockReturnValue({});
	mocks.getOperation.mockResolvedValue(receipt);
	mocks.getSite.mockResolvedValue(site);
	mocks.getApps.mockResolvedValue([]);
	mocks.listClaims.mockResolvedValue([]);
	mocks.removeClaim.mockResolvedValue(true);
});

describe("CmsDeprovisionWorkflow", () => {
	it("rejects a changed site identity before provider cleanup", async () => {
		mocks.getSite.mockResolvedValue({ ...site, slug: "replacement" });
		const { run, fetch } = harness();
		await expect(run()).rejects.toThrow();
		expect(mocks.setSiteStatus).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("rejects another organization's receipt before touching the site", async () => {
		mocks.getOperation.mockResolvedValue({
			...receipt,
			organizationId: "org-2",
		});
		const { run, fetch } = harness();
		await expect(run()).rejects.toThrow();
		expect(mocks.setSiteStatus).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("records only provider-confirmed resources after partial cleanup failure", async () => {
		const { run } = harness(
			Response.json(
				{
					...completeProviderResult,
					success: false,
					deletedMediaBucket: false,
					deletedSandbox: false,
				},
				{ status: 502 },
			),
		);
		await expect(run()).rejects.toThrow();
		expect(mocks.updateOperation).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				deleted: ["durable_object", "bundles"],
			}),
		);
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("does not delete site records when provider omits an outcome", async () => {
		const { run } = harness(
			Response.json({ ...completeProviderResult, deletedSandbox: undefined }),
		);
		await expect(run()).rejects.toThrow();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("deletes the exact owned hostname before CMS resources and site records", async () => {
		const claim = withOwnedHostname();
		const { run, fetch } = harness();
		await run();
		expect(mocks.deleteHostname).toHaveBeenCalledWith(
			expect.anything(),
			claim.providerHostnameId,
			hostname,
		);
		expect(mocks.removeClaim).toHaveBeenCalledWith(expect.anything(), {
			id: claim.id,
			organizationId,
			siteId,
		});
		expect(mocks.deleteHostname).toHaveBeenCalledBefore(mocks.removeClaim);
		expect(mocks.removeClaim).toHaveBeenCalledBefore(fetch);
		expect(fetch).toHaveBeenCalledBefore(mocks.completeOperation);
	});

	it("keeps the claim and stops cleanup if hostname deletion fails", async () => {
		withOwnedHostname();
		mocks.deleteHostname.mockRejectedValueOnce(
			new Error("Cloudflare denied deletion"),
		);
		const { run, fetch } = harness();
		await expect(run()).rejects.toThrow("Cloudflare denied deletion");
		expect(mocks.removeClaim).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("stops before deleting resources when an external domain has no claim", async () => {
		mocks.getSite.mockResolvedValue({ ...site, customDomain: hostname });
		const { run, fetch } = harness();
		await expect(run()).rejects.toThrow();
		expect(mocks.deleteHostname).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("keeps the platform route while removing the CMS site", async () => {
		mocks.getSite.mockResolvedValue({
			...site,
			customDomain: "blog.tedix.tech",
		});
		await harness().run();
		expect(mocks.completeOperation).toHaveBeenCalled();
		expect(mocks.deleteHostname).not.toHaveBeenCalled();
	});

	it("does not repeat cleanup for a successful receipt", async () => {
		const completed = { ...receipt, status: "succeeded" };
		mocks.getOperation.mockResolvedValue(completed);
		const { run, fetch } = harness();
		await expect(run()).resolves.toEqual(completed);
		expect(mocks.setSiteStatus).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});
});
