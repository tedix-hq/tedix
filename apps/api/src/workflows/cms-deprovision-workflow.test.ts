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
const receipt = {
	id: siteId,
	organizationId,
	slug: "acme",
	authoringAppId: null,
	status: "queued",
	stage: "queued",
	deleted: [],
	errors: [],
};
const completeProviderResult = {
	success: true,
	deletedDurableObjectData: true,
	deletedMediaBucket: true,
	deletedBundles: true,
	deletedSiteBuilderObjects: 0,
	deletedSandbox: true,
	errors: [],
};

function harness(cmsResponse: Response) {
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
		do: vi.fn(
			async (
				name: string,
				_options: unknown,
				callback: () => Promise<unknown>,
			) => {
				return callback();
			},
		),
	};
	const event = { instanceId: siteId, payload: { siteId, organizationId } };
	return { workflow, event, step, fetch };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.createDb.mockReturnValue({});
	mocks.getOperation.mockResolvedValue(receipt);
	mocks.getSite.mockResolvedValue({
		id: siteId,
		slug: receipt.slug,
		authoringAppId: receipt.authoringAppId,
	});
	mocks.getApps.mockResolvedValue([]);
	mocks.listClaims.mockResolvedValue([]);
	mocks.findHostname.mockResolvedValue(null);
	mocks.deleteHostname.mockResolvedValue(true);
	mocks.removeClaim.mockResolvedValue(true);
	mocks.updateOperation.mockResolvedValue(receipt);
	mocks.completeOperation.mockResolvedValue({
		...receipt,
		status: "succeeded",
	});
});

describe("CmsDeprovisionWorkflow", () => {
	it("rejects a changed site identity before provider cleanup", async () => {
		mocks.getSite.mockResolvedValue({
			id: siteId,
			slug: "replacement",
			authoringAppId: receipt.authoringAppId,
		});
		const { workflow, event, step, fetch } = harness(
			Response.json(completeProviderResult),
		);
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"CMS deprovision site identity mismatch",
		);
		expect(mocks.setSiteStatus).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("records only provider-confirmed resources after partial cleanup failure", async () => {
		const { workflow, event, step } = harness(
			Response.json(
				{
					...completeProviderResult,
					success: false,
					deletedMediaBucket: false,
					deletedSandbox: false,
					errors: ["R2 bucket unavailable"],
				},
				{ status: 502 },
			),
		);
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"R2 bucket unavailable",
		);
		expect(mocks.updateOperation).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				status: "running",
				deleted: ["durable_object", "bundles"],
			}),
		);
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("does not delete site records when provider omits an outcome", async () => {
		const { workflow, event, step } = harness(
			Response.json({ ...completeProviderResult, deletedSandbox: undefined }),
		);
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"CMS lifecycle omitted a resource cleanup outcome",
		);
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("deletes the exact owned hostname before CMS resources and site records", async () => {
		const claim = {
			id: "claim-a",
			organizationId,
			siteId,
			hostname: "blog.example.com",
			verificationToken: "proof",
			providerHostnameId: "provider-a",
			status: "active",
		};
		mocks.getSite.mockResolvedValue({
			id: siteId,
			slug: "acme",
			authoringAppId: null,
			customDomain: claim.hostname,
		});
		mocks.listClaims.mockResolvedValue([claim]);
		mocks.beginRemovingClaim.mockResolvedValue({
			...claim,
			status: "removing",
		});
		const { workflow, event, step, fetch } = harness(
			Response.json(completeProviderResult),
		);
		await expect(
			workflow.run(event as never, step as never),
		).resolves.toMatchObject({
			deleted: expect.arrayContaining(["hostname", "site"]),
		});
		expect(mocks.deleteHostname).toHaveBeenCalledWith(
			expect.anything(),
			"provider-a",
			"blog.example.com",
		);
		expect(mocks.removeClaim).toHaveBeenCalledWith(
			{},
			{
				id: claim.id,
				organizationId,
				siteId,
			},
		);
		expect(mocks.deleteHostname.mock.invocationCallOrder[0]).toBeLessThan(
			fetch.mock.invocationCallOrder[0]!,
		);
	});

	it("keeps the failed receipt and site if hostname deletion fails", async () => {
		mocks.getSite.mockResolvedValue({
			id: siteId,
			slug: "acme",
			authoringAppId: null,
			customDomain: "blog.example.com",
		});
		const claim = {
			id: "claim-active",
			organizationId,
			siteId,
			hostname: "blog.example.com",
			providerHostnameId: "provider-active",
			status: "active",
		};
		mocks.listClaims.mockResolvedValue([claim]);
		mocks.beginRemovingClaim.mockResolvedValue({
			...claim,
			status: "removing",
		});
		mocks.deleteHostname.mockRejectedValue(
			new Error("Cloudflare denied deletion"),
		);
		const { workflow, event, step, fetch } = harness(
			Response.json(completeProviderResult),
		);
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"Cloudflare denied deletion",
		);
		expect(mocks.deleteHostname).toHaveBeenCalledWith(
			expect.anything(),
			"provider-active",
			"blog.example.com",
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it("stops before deleting resources when an external domain has no claim", async () => {
		mocks.getSite.mockResolvedValue({
			id: siteId,
			slug: "acme",
			authoringAppId: null,
			customDomain: "blog.example.com",
		});
		const { workflow, event, step, fetch } = harness(
			Response.json(completeProviderResult),
		);
		await expect(workflow.run(event as never, step as never)).rejects.toThrow(
			"CMS custom domain has no domain claim",
		);
		expect(mocks.findHostname).not.toHaveBeenCalled();
		expect(mocks.deleteHostname).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});

	it.each(["tedix.dev", "blog.tedix.tech"])(
		"keeps the platform route for %s while removing the CMS site",
		async (customDomain) => {
			mocks.getSite.mockResolvedValue({
				id: siteId,
				slug: "acme",
				authoringAppId: null,
				customDomain,
			});
			const { workflow, event, step, fetch } = harness(
				Response.json(completeProviderResult),
			);
			await expect(
				workflow.run(event as never, step as never),
			).resolves.toMatchObject({
				deleted: expect.arrayContaining(["durable_object", "site"]),
			});
			expect(mocks.findHostname).not.toHaveBeenCalled();
			expect(mocks.deleteHostname).not.toHaveBeenCalled();
			expect(fetch).toHaveBeenCalledOnce();
			expect(mocks.completeOperation).toHaveBeenCalledWith(
				{},
				expect.objectContaining({
					deleted: expect.not.arrayContaining(["hostname"]),
				}),
			);
		},
	);

	it("does not repeat cleanup for a successful receipt", async () => {
		mocks.getOperation.mockResolvedValue({ ...receipt, status: "succeeded" });
		const { workflow, event, step, fetch } = harness(
			Response.json(completeProviderResult),
		);
		await expect(
			workflow.run(event as never, step as never),
		).resolves.toMatchObject({ status: "succeeded" });
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.completeOperation).not.toHaveBeenCalled();
	});
});
