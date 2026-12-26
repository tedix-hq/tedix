import { createRouterClient } from "@orpc/server";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

const mocks = vi.hoisted(() => ({
	ensurePersonalOrg: vi.fn(),
	autoProvisionFirstTedi: vi.fn(),
	getOrganizationAggregatorGateways: vi.fn(),
	getAppBySlugForOrg: vi.fn(),
	ensureOrganizationUnifiedGateway: vi.fn(),
}));

vi.mock("@tedix/db/queries/organization-sync", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-sync")
	>()),
	ensurePersonalOrg: mocks.ensurePersonalOrg,
}));

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	hasPendingInvitation: async () => false,
}));

vi.mock("../../lib/tedi-provisioning", () => ({
	autoProvisionFirstTedi: mocks.autoProvisionFirstTedi,
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/apps")>()),
	getAppBySlugForOrg: mocks.getAppBySlugForOrg,
}));

vi.mock("@tedix/db/queries/member-memberships", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/member-memberships")
	>()),
	getOrganizationAggregatorGateways: mocks.getOrganizationAggregatorGateways,
}));

vi.mock("../../lib/organization-mcp-gateway", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../lib/organization-mcp-gateway")
	>()),
	ensureOrganizationUnifiedGateway: mocks.ensureOrganizationUnifiedGateway,
}));

const { userContext } = bindTestContexts({
	organizationId: null,
	url: "https://api.tedix.test/rpc/organizations",
	env: {
		ENVIRONMENT: "test",
		DESCOPE_PROJECT_ID: "P2fictional",
		TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
	} as CloudflareEnv,
	// A caller with no tenant claim onboards through the personal org path.
	user: { tenantId: null, claims: { email: "new-user@example.com" } },
});

const PERSONAL_ORG = {
	id: ORGANIZATION_ID,
	name: "New User's Workspace",
	slug: "personal-a1b2c3d4",
	type: "personal",
	descopeTenantId: "personal_user-1",
	logoUrl: null,
	description: null,
	appsCount: null,
	features: {},
	metadata: null,
	createdAt: "2026-08-17T00:00:00.000Z",
	updatedAt: "2026-08-17T00:00:00.000Z",
};

const MEMBER = {
	id: "1b6c8f3a-9d2e-4b1f-8c7a-5e6d7f8a9b0c",
	organizationId: ORGANIZATION_ID,
	descopeUserId: "user-1",
	email: "new-user@example.com",
	name: null,
	avatarUrl: null,
	role: "owner",
	customPermissions: null,
	status: "active",
	invitedAt: null,
	invitedBy: null,
	inviteAcceptedAt: null,
	lastActiveAt: null,
	createdAt: "2026-08-17T00:00:00.000Z",
	updatedAt: "2026-08-17T00:00:00.000Z",
};

describe("organizations.getMyOrganization gateway assignment", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.ensurePersonalOrg.mockResolvedValue({
			organization: { ...PERSONAL_ORG },
			member: { ...MEMBER },
			created: true,
		});
		mocks.autoProvisionFirstTedi.mockResolvedValue({
			tediId: "tedi-default",
			slug: "tedi-default",
			name: "New's Tedi",
		});
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
	});

	it("assigns and syncs the first tedi to the unified gateway before OS is enabled", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});

		await expect(client.getMyOrganization({})).resolves.toMatchObject({
			organization: { id: ORGANIZATION_ID },
			created: { organization: true, member: true },
		});

		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				organizationId: ORGANIZATION_ID,
				organizationSlug: PERSONAL_ORG.slug,
			}),
		);
		expect(mocks.autoProvisionFirstTedi).toHaveBeenCalledBefore(
			mocks.ensureOrganizationUnifiedGateway,
		);
	});

	it("reports a retryable assignment failure and retries only until the gateway is ready", async () => {
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});
		mocks.ensureOrganizationUnifiedGateway.mockRejectedValueOnce(
			new Error("Descope unavailable"),
		);
		await expect(client.getMyOrganization({})).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledOnce();

		// The first attempt created the tedi but left the gateway unfinished.
		mocks.ensurePersonalOrg.mockResolvedValue({
			organization: { ...PERSONAL_ORG },
			member: { ...MEMBER },
			created: false,
		});
		mocks.autoProvisionFirstTedi.mockResolvedValue(null);

		await client.getMyOrganization({});
		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledTimes(2);

		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([
				[
					ORGANIZATION_ID,
					{ slug: "personal-a1b2c3d4-unified", customMcpDomain: null },
				],
			]),
		);
		await client.getMyOrganization({});
		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledTimes(2);
	});

	it("re-runs the reconciler when this request created the tedi behind a ready gateway", async () => {
		mocks.ensurePersonalOrg.mockResolvedValue({
			organization: { ...PERSONAL_ORG, features: { os: true } },
			member: { ...MEMBER },
			created: false,
		});
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([
				[
					ORGANIZATION_ID,
					{ slug: "personal-a1b2c3d4-unified", customMcpDomain: null },
				],
			]),
		);
		const { organizationsContractRouter } = await import("./organizations");
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext(),
		});

		await client.getMyOrganization({});

		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				organizationId: ORGANIZATION_ID,
				gatewaySlug: "personal-a1b2c3d4-unified",
			}),
		);
	});

	it("projects tools onto the seeded local gateway, and skips a repeat projection", async () => {
		mocks.autoProvisionFirstTedi.mockResolvedValue(null);
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([
				[ORGANIZATION_ID, { slug: "tedix-unified", customMcpDomain: null }],
			]),
		);
		mocks.getAppBySlugForOrg
			.mockResolvedValueOnce({ metadata: { mcpConfig: { codeMode: true } } })
			.mockResolvedValueOnce({
				metadata: { mcpConfig: { provisioningStatus: "ready" } },
			});
		const { organizationsContractRouter } = await import("./organizations");
		const context = userContext();
		context.env = {
			...context.env,
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
			TEDIX_LOCAL_DEMO_ENABLED: "true",
		} as CloudflareEnv;
		const client = createRouterClient(organizationsContractRouter, { context });
		await client.getMyOrganization({});
		expect(
			mocks.ensureOrganizationUnifiedGateway,
		).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			context.env,
			expect.objectContaining({
				organizationId: ORGANIZATION_ID,
				gatewaySlug: "tedix-unified",
			}),
		);
		await client.getMyOrganization({});
		expect(mocks.ensureOrganizationUnifiedGateway).toHaveBeenCalledOnce();
	});
});
