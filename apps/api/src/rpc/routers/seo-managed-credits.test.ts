import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { seoContractRouter } from "./seo";

const mocks = vi.hoisted(() => ({
	getAppById: vi.fn(),
	getBillingServiceCreditSnapshot: vi.fn(),
	getOrgSecret: vi.fn(),
	getOrganizationById: vi.fn(),
	recordBillingProviderUsage: vi.fn(),
	releaseBillingServiceCreditReservation: vi.fn(),
	reserveBillingServiceCredits: vi.fn(),
	settleBillingServiceCreditUsage: vi.fn(),
	updateApp: vi.fn(),
}));

vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: mocks.getAppById,
	updateApp: mocks.updateApp,
}));
vi.mock("@tedix/db/queries/billing/provider-usage", () => ({
	recordBillingProviderUsage: mocks.recordBillingProviderUsage,
}));
vi.mock("@tedix/db/queries/billing-service-credits/snapshot", () => ({
	getBillingServiceCreditSnapshot: mocks.getBillingServiceCreditSnapshot,
}));
vi.mock("@tedix/db/queries/billing-service-credits/reservations", () => ({
	releaseBillingServiceCreditReservation:
		mocks.releaseBillingServiceCreditReservation,
	reserveBillingServiceCredits: mocks.reserveBillingServiceCredits,
}));
vi.mock("@tedix/db/queries/billing-service-credits/settlement", () => ({
	settleBillingServiceCreditUsage: mocks.settleBillingServiceCreditUsage,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: mocks.getOrgSecret,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.getOrganizationById,
}));

const APP_ID = "019fb001-d4e5-76d0-b9ad-72ce5939392a";
const ORG_ID = "019fb002-622c-782a-919d-26327502d9c8";

function context(headers = new Headers()): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			DATAFORSEO_MANAGED_ENABLED: "true",
			DATAFORSEO_API_KEY: "base64-login-password",
		} as unknown as CloudflareEnv,
		headers,
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/seo"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: "user-1",
			dct: "tenant-1",
			permissions: ["apps:read"],
			roles: [],
		},
	};
}

function providerJson(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

function providerTask(task: Record<string, unknown>) {
	return providerJson({
		status_code: 20000,
		status_message: "Ok.",
		tasks: [
			{
				status_code: 20000,
				status_message: "Ok.",
				path: [
					"v3",
					"dataforseo_labs",
					"google",
					"keyword_suggestions",
					"live",
				],
				...task,
			},
		],
	});
}

function stubFetch(response: () => Response) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => response()),
	);
}

const unverifiedAccountResponse = () =>
	providerJson(
		{
			status_code: 40104,
			status_message: "Please verify your account before using the API.",
			cost: 0,
			tasks: null,
		},
		403,
	);

const client = (headers?: Headers) =>
	createRouterClient(seoContractRouter, { context: context(headers) });

const reservation = {
	allowed: true,
	replayed: false,
	reservation: {
		id: "reservation-1",
		rateCardId: "seo-research-keywords-v1",
		creditsReserved: 4,
	},
	rateCard: {},
	snapshot: {},
};

const research = (headers?: Headers) =>
	client(headers).researchKeywords({ appId: APP_ID, keyword: "managed seo" });

describe("managed SEO credits", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getAppById.mockResolvedValue({
			id: APP_ID,
			organizationId: ORG_ID,
			metadata: {},
		});
		mocks.reserveBillingServiceCredits.mockResolvedValue(reservation);
		mocks.settleBillingServiceCreditUsage.mockResolvedValue({
			id: "reservation-1",
			status: "settled",
		});
		mocks.getBillingServiceCreditSnapshot.mockResolvedValue({
			availableCredits: 96,
		});
		mocks.releaseBillingServiceCreditReservation.mockResolvedValue(null);
		stubFetch(() =>
			providerTask({
				id: "provider-task-1",
				cost: 0.0125,
				result: [
					{
						items: [
							{
								keyword: "managed seo research",
								keyword_info: { search_volume: 42 },
							},
						],
					},
				],
			}),
		);
	});

	it.each([
		"foo://example.com",
		"https://intranet.",
		"127.0.0.1",
		"http://0x7f000001",
		"https://[::1]",
	])("rejects domain %s before billing or provider calls", async (domain) => {
		await expect(
			client().getDomainOverview({ appId: APP_ID, domain }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.reserveBillingServiceCredits).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	it("reserves before a managed call and settles from its provider receipt", async () => {
		const result = await research(
			new Headers({ "Idempotency-Key": "workflow-call-1" }),
		);

		expect(mocks.reserveBillingServiceCredits).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				serviceKey: "seo",
				operationKey: "research_keywords",
				idempotencyKey: `seo:${ORG_ID}:research_keywords:workflow-call-1`,
			}),
		);
		expect(mocks.settleBillingServiceCreditUsage).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				reservationId: "reservation-1",
				providerUsageId: "dataforseo:provider-task-1",
				providerCostMicros: 12_500,
				providerSucceeded: true,
			}),
		);
		expect(result.receipt).toMatchObject({
			providerTaskId: "provider-task-1",
			costMicros: 12_500,
			billing: {
				credentialMode: "managed",
				rateCardId: "seo-research-keywords-v1",
				creditsDebited: 4,
				creditsRemaining: 96,
			},
		});
	});

	it("returns settled research when reading the credit balance throws", async () => {
		mocks.getBillingServiceCreditSnapshot.mockRejectedValueOnce(
			new Error("Credit balance unavailable"),
		);

		await expect(research()).resolves.toMatchObject({
			items: [{ keyword: "managed seo research" }],
			receipt: { billing: { creditsDebited: 4, creditsRemaining: null } },
		});
		expect(mocks.settleBillingServiceCreditUsage).toHaveBeenCalledOnce();
		expect(mocks.releaseBillingServiceCreditReservation).not.toHaveBeenCalled();
	});

	it("records a cost-only receipt and returns a defined error for a failed provider task", async () => {
		stubFetch(() =>
			providerTask({
				id: "provider-task-failed",
				status_code: 40201,
				status_message: "Provider account access is temporarily paused.",
				cost: 0,
				result: null,
			}),
		);

		await expect(research()).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			data: {
				receipt: { providerTaskId: "provider-task-failed", statusCode: 40201 },
			},
		});
		expect(mocks.settleBillingServiceCreditUsage).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				reservationId: "reservation-1",
				providerUsageId: "dataforseo:provider-task-failed",
				providerCostMicros: 0,
				providerSucceeded: false,
			}),
		);
	});

	it("gives a trial a way to continue without offering pay-as-you-go", async () => {
		mocks.reserveBillingServiceCredits.mockResolvedValue({
			allowed: false,
			code: "monthly_credit_limit_reached",
			snapshot: { status: "trial" },
		});
		const refusal = research();
		await expect(refusal).rejects.toMatchObject({
			message: expect.stringContaining("Trial credits do not renew"),
		});
		await expect(refusal).rejects.not.toThrow(/pay-as-you-go/);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not make a second paid call for an in-flight idempotency key", async () => {
		mocks.reserveBillingServiceCredits.mockResolvedValue({
			...reservation,
			replayed: true,
		});

		await expect(
			research(new Headers({ "Idempotency-Key": "workflow-call-1" })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(fetch).not.toHaveBeenCalled();
		expect(mocks.settleBillingServiceCreditUsage).not.toHaveBeenCalled();
	});

	it("releases a reservation without a provider receipt and sends recovery metadata over the oRPC wire", async () => {
		stubFetch(unverifiedAccountResponse);
		const handler = new RPCHandler({ seo: seoContractRouter });
		const result = await handler.handle(
			new Request("https://api.tedix.test/rpc/seo/researchKeywords", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					json: { appId: APP_ID, keyword: "managed seo" },
				}),
			}),
			{ prefix: "/rpc", context: context() },
		);

		expect(result.response?.status).toBe(502);
		await expect(result.response?.json()).resolves.toMatchObject({
			json: {
				code: "BAD_GATEWAY",
				data: {
					provider: "dataforseo",
					providerStatusCode: 40104,
					recoveryAction: "verify_account",
					receipt: null,
				},
			},
		});
		expect(mocks.releaseBillingServiceCreditReservation).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				reservationId: "reservation-1",
				reason: "provider_call_failed",
			}),
		);
		expect(mocks.settleBillingServiceCreditUsage).not.toHaveBeenCalled();
	});
});
