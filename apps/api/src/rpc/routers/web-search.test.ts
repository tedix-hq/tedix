import { createRouterClient } from "@orpc/server";
import { WEB_SEARCH_COST_SOURCE } from "@tedix/api-contract/schemas/web-search";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { webSearchContractRouter } from "./web-search";

const mocks = vi.hoisted(() => ({
	organization: vi.fn(),
	tedi: vi.fn(),
	provider: vi.fn(),
	credential: vi.fn(),
	websearch: vi.fn(),
	fetch: vi.fn(),
	runnerPolicy: vi.fn(),
	costs: vi.fn(),
	reserve: vi.fn(),
	settle: vi.fn(),
	release: vi.fn(),
}));
vi.mock("@tedix/db/queries/billing-service-credits/reservations", () => ({
	reserveBillingServiceCredits: mocks.reserve,
	releaseBillingServiceCreditReservation: mocks.release,
}));
vi.mock("@tedix/db/queries/billing-service-credits/settlement", () => ({
	settleBillingServiceCreditUsage: mocks.settle,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.organization,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/connection-providers", () => ({
	getConnectionProviderById: mocks.provider,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: mocks.costs,
}));
vi.mock("./connections/policy-resolution", () => ({
	resolveCredentialChain: mocks.credential,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: mocks.runnerPolicy,
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: async () => null,
}));

const orgId = "00000000-0000-4000-8000-000000000001";
const tediId = "00000000-0000-4000-8000-000000000002";
const { apiKeyContext } = bindTestContexts({
	organizationId: orgId,
	url: "https://api.example.test/rpc/web-search",
});
const policy = {
	enabled: true,
	provider: "tavily",
	fallbackProvider: "firecrawl",
	maxResults: 3,
};
const setSearchPolicy = (webSearch: Record<string, unknown>) =>
	mocks.organization.mockResolvedValue({
		id: orgId,
		descopeTenantId: "tenant-example",
		metadata: { webSearch },
	});

function managedContext() {
	const context = apiKeyContext({ scopes: ["web-search:execute"] });
	return {
		...context,
		env: {
			...context.env,
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			AI_GATEWAY_LLM_ID: "admitted-gateway",
			AI: { websearch: mocks.websearch, aiGatewayLogId: null },
		} as CloudflareEnv,
		tediId,
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal("fetch", mocks.fetch);
	setSearchPolicy(policy);
	mocks.tedi.mockResolvedValue({ id: tediId, retiredAt: null });
	mocks.provider.mockImplementation(async (_db, id) => ({ descopeAppId: id }));
	mocks.credential.mockResolvedValue({ accessToken: "test-token" });
	mocks.reserve.mockResolvedValue({ allowed: true, replayed: false });
	mocks.costs.mockResolvedValue([]);
	mocks.websearch.mockImplementation(async () => Response.json({ items: [] }));
	mocks.fetch.mockImplementation(async () => Response.json({ results: [] }));
});
afterEach(() => vi.unstubAllGlobals());

it("passes organization routing and resolves only that organization's API-key connections", async () => {
	const context = managedContext();
	const client = createRouterClient(webSearchContractRouter, { context });
	mocks.runnerPolicy.mockResolvedValue({ tedixCredits: "off" });
	await expect(
		client.search({ query: "release", limit: 8 }),
	).resolves.toMatchObject({
		status: "ok",
	});
	expect(mocks.provider).toHaveBeenCalledExactlyOnceWith(
		context.db,
		"tavily-api-key",
	);
	expect(mocks.credential).toHaveBeenCalledExactlyOnceWith(context, {
		organizationId: orgId,
		descopeTenantId: "tenant-example",
		providerId: "tavily-api-key",
		scope: "tenant",
	});
	const [url, request] = mocks.fetch.mock.calls[0]!;
	expect(url).toBe("https://api.tavily.com/search");
	expect(request.headers.Authorization).toBe("Bearer test-token");
	expect(JSON.parse(request.body)).toMatchObject({
		query: "release",
		max_results: 3,
	});
	expect(mocks.reserve).not.toHaveBeenCalled();
	expect(mocks.costs.mock.calls[0]![1]).toMatchObject([
		{ orgId, tediId, source: `${WEB_SEARCH_COST_SOURCE}:tenant` },
	]);
});

it("rejects a tedi outside the organization before accessing credentials", async () => {
	mocks.tedi.mockResolvedValue(null);
	const context = {
		...apiKeyContext({ scopes: ["web-search:execute"] }),
		tediId,
	};
	const client = createRouterClient(webSearchContractRouter, { context });
	await expect(client.search({ query: "release" })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(mocks.fetch).not.toHaveBeenCalled();
	expect(mocks.credential).not.toHaveBeenCalled();
});

it("charges a managed search through the web search rate card and releases a failed one", async () => {
	setSearchPolicy({ enabled: true });
	const client = createRouterClient(webSearchContractRouter, {
		context: managedContext(),
	});
	await expect(client.search({ query: "release" })).resolves.toMatchObject({
		status: "ok",
	});
	expect(mocks.reserve.mock.calls[0]![1]).toMatchObject({
		organizationId: orgId,
		tediId,
		serviceKey: "web_search",
		operationKey: "search",
	});
	expect(mocks.settle.mock.calls[0]![1]).toMatchObject({
		reservationId: mocks.reserve.mock.calls[0]![1].id,
		providerSucceeded: true,
	});

	mocks.websearch.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await client.search({ query: "release" });
	expect(mocks.release.mock.calls[0]![1]).toMatchObject({
		reservationId: mocks.reserve.mock.calls[1]![1].id,
		reason: "search_failed",
	});
	expect(mocks.settle).toHaveBeenCalledTimes(1);

	mocks.reserve.mockResolvedValueOnce({
		allowed: false,
		code: "monthly_credit_limit_reached",
		snapshot: { periodEnd: "2027-01-01T00:00:00.000Z" },
	});
	await expect(client.search({ query: "release" })).resolves.toMatchObject({
		status: "unavailable",
		message:
			"This month's Tedix credits are used up. Credits and caps renew on January 1, 2027 (UTC). An organization owner can buy a top-up or turn on pay-as-you-go in Billing.",
	});
	expect(mocks.websearch).toHaveBeenCalledTimes(2);
});

it.each(["ai-gateway", "tavily"] as const)(
	"refuses a Tedix-paid search with credits off when %s is configured first",
	async (provider) => {
		setSearchPolicy({
			enabled: true,
			provider,
			fallbackProvider: "ai-gateway",
		});
		mocks.runnerPolicy.mockResolvedValue({
			tedixCredits: "off",
			providerFallback: "tedix_included",
		});
		mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
		const client = createRouterClient(webSearchContractRouter, {
			context: managedContext(),
		});
		await expect(client.search({ query: "release" })).resolves.toMatchObject({
			status: "unavailable",
			message: expect.stringContaining("uses its own providers only"),
		});
		expect(mocks.websearch).not.toHaveBeenCalled();
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.costs).toHaveBeenCalledTimes(provider === "tavily" ? 1 : 0);
	},
);

it.each([false, true])(
	"only switches payer after a failed tenant search when Providers allow it (%s)",
	async (allowFallback) => {
		setSearchPolicy({
			enabled: true,
			provider: "tavily",
			fallbackProvider: "ai-gateway",
		});
		mocks.runnerPolicy.mockResolvedValue({
			tedixCredits: "on",
			providerFallback: allowFallback ? "tedix_included" : "own_only",
		});
		mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
		const client = createRouterClient(webSearchContractRouter, {
			context: managedContext(),
		});
		const output = await client.search({ query: "release" });
		expect(mocks.costs.mock.calls[0]![1]).toMatchObject([
			{
				provider: "tavily",
				source: `${WEB_SEARCH_COST_SOURCE}:tenant`,
				success: false,
			},
		]);
		if (!allowFallback) {
			expect(output).toMatchObject({
				status: "unavailable",
				message: expect.stringContaining(
					"do not allow fallback to Tedix credits",
				),
			});
			expect(mocks.websearch).not.toHaveBeenCalled();
			expect(mocks.reserve).not.toHaveBeenCalled();
			return;
		}
		expect(output.status).toBe("ok");
		expect(mocks.websearch).toHaveBeenCalledExactlyOnceWith({
			gatewayId: "admitted-gateway",
			query: "release",
			limit: 5,
		});
		expect(mocks.costs.mock.calls[1]![1]).toMatchObject([
			{
				provider: "ai-gateway",
				gatewayId: "admitted-gateway",
				source: `${WEB_SEARCH_COST_SOURCE}:tedix`,
				success: true,
			},
		]);
		expect(mocks.settle.mock.calls[0]![1]).toMatchObject({
			provider: "ai-gateway",
		});
	},
);
