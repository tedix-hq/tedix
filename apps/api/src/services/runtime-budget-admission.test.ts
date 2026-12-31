import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import type { WalletHoldInput } from "@tedix/api-contract/schemas/billing-wallet";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { authorizeRuntimeBudget } from "./runtime-budget-admission";

const mocks = vi.hoisted(() => ({
	getInferenceAdmissionReads: vi.fn(),
	getCreditPoolSnapshot: vi.fn(),
	estimateAiCredits: vi.fn(),
	estimateProviderCostMicros: vi.fn(),
	priceWithPlanFx: vi.fn(),
	insertExecution: vi.fn(),
	wallet: vi.fn(),
	tedixCreditsOff: vi.fn(),
}));

vi.mock("@tedix/db/queries/runner-policy", () => ({
	getTedixCreditsOff: mocks.tedixCreditsOff,
}));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getModelCatalogConfig: async () =>
		modelCatalogConfig([
			modelCatalogEntry("workers-ai/test"),
			modelCatalogEntry("azure-openai/gpt-5.6-sol", { tier: "balanced" }),
		]),
}));
vi.mock("@tedix/db/queries/billing/inference-admission", () => ({
	getInferenceAdmissionReads: mocks.getInferenceAdmissionReads,
}));
vi.mock("@tedix/db/queries/billing/credit-pool", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-pool")
	>()),
	getCreditPoolSnapshot: mocks.getCreditPoolSnapshot,
}));
vi.mock("@tedix/db/queries/billing/ai-credit-estimates", async (original) => ({
	outputTokensWithin: (
		await original<
			typeof import("@tedix/db/queries/billing/ai-credit-estimates")
		>()
	).outputTokensWithin,
	estimateAiCredits: mocks.estimateAiCredits,
	estimateProviderCostMicros: mocks.estimateProviderCostMicros,
	prepareAiCreditEstimate: async () => mocks.priceWithPlanFx,
}));
vi.mock("@tedix/db/queries/provider-executions", () => ({
	buildProviderExecutionInsertStatement: mocks.insertExecution,
}));

const nowMs = Date.parse("2026-08-02T12:00:00.000Z");
const entitlement = {
	organizationId: "org-1",
	status: "active",
	effectivePeriod: {
		startsAt: "2026-08-01T00:00:00.000Z",
		endsAt: "2026-09-01T00:00:00.000Z",
	},
	profile: { key: "starter", name: "Developer" },
	limits: {
		includedMonthlyCredits: 500,
		maxTedis: 1,
		maxCronJobsPerTedi: 5,
		maxIterationsPerTask: 12,
	},
	grants: [],
	source: "installation",
	version: 1,
};

const plan = { id: "plan-1", creditFx: { microUsdPerEur: 1 } };
const policies = { organization: { dailyTokenLimit: 20_000 }, tediFound: true };
const reads = { entitlement, policies, billingPlan: plan };

type BudgetInput = Parameters<typeof authorizeRuntimeBudget>[0];

function admit(
	request: Partial<BudgetInput["request"]> = {},
	options: Partial<Omit<BudgetInput, "request">> = {},
) {
	return authorizeRuntimeBudget({
		db: {} as BudgetInput["db"],
		env: {
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			MCP_SERVICE: { wallet: mocks.wallet },
		},
		request: {
			organizationId: "org-1",
			settlementMode: "managed",
			source: "operator",
			provider: "workers-ai",
			model: "test",
			estimatedInputTokens: 10,
			estimatedOutputTokens: 20,
			idempotencyKey: "inference:test",
			...request,
		},
		nowMs,
		...options,
	});
}

const execution = {
	billingReservationId: "original-hold",
	sendBefore: "2026-08-02T12:00:30.000Z",
} as NonNullable<BudgetInput["execution"]>;
const guard = { kind: "provider_execution_admission" } as const;
const admitExecution = (executionPersisted = false) =>
	admit(
		{ tediId: "tedi-1", userId: "user-1" },
		{
			execution,
			executionGuard: guard,
			executionPersisted,
			workItemId: "work-1",
		},
	);

const balancedModel = {
	provider: "azure-openai",
	model: "gpt-5.6-sol",
};

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.tedixCreditsOff.mockResolvedValue(false);
	mocks.getInferenceAdmissionReads.mockResolvedValue(reads);
	mocks.priceWithPlanFx.mockReturnValue({ credits: 3, creditsFor: () => 3 });
	mocks.insertExecution.mockResolvedValue({ meta: { changes: 1 } });
	mocks.wallet.mockImplementation(
		async (_org: string, route: string, body: WalletHoldInput) =>
			route === "hold"
				? {
						allowed: true,
						holdId: body.holdId,
						credits: body.credits,
						expiresAt: body.expiresAt,
						replayed: false,
					}
				: { released: true },
	);
});

describe("runtime entitlement inference admission", () => {
	it("refuses an unpriced model in preflight even when credits are available", async () => {
		mocks.getCreditPoolSnapshot.mockResolvedValue({
			status: "active",
			periodStart: entitlement.effectivePeriod.startsAt,
			periodEnd: entitlement.effectivePeriod.endsAt,
			creditFx: plan.creditFx,
			availableCredits: 10,
			tediCap: null,
			memberCap: null,
		});
		mocks.estimateAiCredits.mockReturnValue(null);

		expect(await admit(balancedModel, { preflightOnly: true })).toMatchObject({
			allowed: false,
			code: "pricing_unavailable",
		});
		expect(mocks.wallet).not.toHaveBeenCalled();
	});

	it("refuses a Tedix-paid call while the organization has Tedix credits off", async () => {
		mocks.tedixCreditsOff.mockResolvedValue(true);
		expect(await admitExecution()).toMatchObject({
			allowed: false,
			code: "tedix_credits_off",
		});
		expect(mocks.wallet).not.toHaveBeenCalled();
		expect(mocks.insertExecution).not.toHaveBeenCalled();
	});

	it("still admits a call the organization's own key pays for while credits are off", async () => {
		mocks.tedixCreditsOff.mockResolvedValue(true);
		expect(await admit({}, { tenantPaid: true })).toMatchObject({
			allowed: true,
			tenantPaid: true,
		});
		expect(mocks.wallet).not.toHaveBeenCalled();
	});

	it("returns the member cap refusal for an organization-key call even with Tedix credits off", async () => {
		mocks.tedixCreditsOff.mockResolvedValue(true);
		mocks.estimateProviderCostMicros.mockResolvedValue(29_000);
		const code = "member_monthly_credit_cap_reached";
		mocks.wallet.mockResolvedValueOnce({ allowed: false, code });
		expect(
			await admit({ userId: "user-1" }, { tenantPaid: true, execution }),
		).toMatchObject({
			allowed: false,
			code,
			message: expect.stringContaining("September 1, 2026 (UTC)"),
		});
		expect(mocks.wallet).toHaveBeenCalledExactlyOnceWith(
			"org-1",
			"admit-member-key",
			{
				organizationId: "org-1",
				userId: "user-1",
				idempotencyKey: "inference:test",
				providerCostMicros: 29_000,
			},
		);
	});

	it("preflights organization-paid inference without Tedix pricing or credits", async () => {
		mocks.tedixCreditsOff.mockResolvedValue(true);
		expect(
			await admit(
				{ provider: "gateway", model: "team/chat" },
				{ preflightOnly: true, tenantPaid: true },
			),
		).toMatchObject({
			allowed: true,
			reservationId: null,
			estimatedCredits: 0,
		});
		expect(mocks.getCreditPoolSnapshot).not.toHaveBeenCalled();
		expect(mocks.estimateAiCredits).not.toHaveBeenCalled();
		expect(mocks.wallet).not.toHaveBeenCalled();
	});

	it("fails closed when the caller and deployment use different settlement modes", async () => {
		await expect(admit({ settlementMode: "external" })).rejects.toThrow(
			/mode mismatch/,
		);
		expect(mocks.wallet).not.toHaveBeenCalled();
	});

	it("denies a model outside the organization's allowed tiers", async () => {
		mocks.getInferenceAdmissionReads.mockResolvedValue({
			...reads,
			policies: {
				...policies,
				organization: { allowedModelTiers: ["economy"] },
			},
		});
		expect(await admit(balancedModel)).toMatchObject({
			allowed: false,
			code: "model_tier_not_allowed",
		});
		expect(mocks.wallet).not.toHaveBeenCalled();
	});

	// Unresolved policy must not turn a clean entitlement denial into an error.
	it.each([
		["entitlement_not_configured", null],
		["entitlement_inactive", { ...entitlement, status: "suspended" }],
		[
			"entitlement_period_inactive",
			{
				...entitlement,
				effectivePeriod: {
					startsAt: "2026-06-01T00:00:00.000Z",
					endsAt: "2026-07-01T00:00:00.000Z",
				},
			},
		],
	] as const)(
		"returns %s even when policy is unresolved",
		async (code, value) => {
			mocks.getInferenceAdmissionReads.mockResolvedValue({
				entitlement: value,
				policies: null,
			});
			expect(await admit()).toMatchObject({ allowed: false, code });
			expect(mocks.wallet).not.toHaveBeenCalled();
		},
	);

	it("fails closed when attributed tedi policy cannot be resolved", async () => {
		mocks.getInferenceAdmissionReads.mockResolvedValue({
			...reads,
			policies: { ...policies, tediFound: false },
		});
		await expect(admit({ tediId: "missing" })).rejects.toThrow(
			/does not resolve in D1/,
		);
	});
});
describe("the last credits", () => {
	// 7 credits of input, then one per 1,000 output tokens.
	const creditsFor = (output: number) => 7 + Math.ceil(output / 1_000);
	const reply = { userId: "user-1", estimatedOutputTokens: 13_000 };
	const grant = (credits: number) =>
		mocks.wallet.mockImplementation(async (_org, _route, body) => ({
			allowed: true,
			holdId: body.holdId,
			credits,
			expiresAt: body.expiresAt,
			replayed: false,
		}));
	beforeEach(() => {
		mocks.priceWithPlanFx.mockReturnValue({ credits: 20, creditsFor });
	});

	it("limits a reply's output to what 18 left credits pay for", async () => {
		grant(18);
		expect(await admit(reply, { capsOutput: true })).toMatchObject({
			allowed: true,
			estimatedCredits: 18,
			maxOutputTokens: 11_000,
		});
		expect(mocks.wallet).toHaveBeenCalledExactlyOnceWith(
			"org-1",
			"hold",
			expect.objectContaining({ credits: 20, minCredits: 9, reply: true }),
		);
		grant(20);
		expect(await admit(reply, { capsOutput: true })).not.toHaveProperty(
			"maxOutputTokens",
		);
	});

	it.each([
		["the sender cannot lower its limit", reply, {}],
		[
			"no person started the call",
			{ ...reply, userId: null },
			{ capsOutput: true },
		],
	])("asks for the whole hold when %s", async (_label, request, options) => {
		await admit(request, options);
		expect(mocks.wallet.mock.calls[0]![2]).not.toHaveProperty("minCredits");
	});
});
describe("managed execution fence", () => {
	it("holds plan-priced credits against tedi, member, and Work budgets and writes the guarded fence", async () => {
		expect(await admitExecution()).toMatchObject({
			allowed: true,
			reservationId: "original-hold",
			expiresAt: "2026-08-02T12:00:30.000Z",
		});
		expect(mocks.priceWithPlanFx).toHaveBeenCalledWith(plan.creditFx);
		expect(mocks.wallet).toHaveBeenCalledExactlyOnceWith(
			"org-1",
			"hold",
			expect.objectContaining({
				workItemId: "work-1",
				tediId: "tedi-1",
				userId: "user-1",
				credits: 3,
				idempotencyKey: "inference:test",
				holdId: "original-hold",
				expiresAt: "2026-08-02T12:00:30.000Z",
			}),
		);
		expect(mocks.insertExecution).toHaveBeenCalledWith({}, execution, guard);
	});

	it("returns a member cap refusal with its renewal date and releases nothing", async () => {
		const code = "member_monthly_credit_cap_reached";
		mocks.wallet.mockResolvedValueOnce({ allowed: false, code });
		expect(await admitExecution()).toMatchObject({
			allowed: false,
			code,
			message: expect.stringContaining("September 1, 2026 (UTC)"),
		});
		expect(mocks.wallet).toHaveBeenCalledExactlyOnceWith(
			"org-1",
			"hold",
			expect.any(Object),
		);
	});

	it("reports the actual quote on a trial that still has usable credits", async () => {
		mocks.priceWithPlanFx.mockReturnValue({
			credits: 40,
			creditsFor: () => 24,
		});
		mocks.wallet.mockResolvedValue({
			allowed: false,
			code: "monthly_credit_limit_reached",
			limit: { status: "trial", includedCredits: 100, leftCredits: 18.5 },
		});
		const decision = await admit({ userId: "user-1" }, { capsOutput: true });
		expect(decision).toMatchObject({
			allowed: false,
			shortfall: { leftCredits: 18.5, neededCredits: 24 },
			message: expect.stringContaining(
				"Only 18.5 credits are left, and this needs at least 24.",
			),
		});
		expect(decision.allowed ? "" : decision.message).toContain(
			"Trial credits do not renew.",
		);
	});

	// Production, 27 Dec 2026: a plan assigned until that day made the refusal
	// name it as the renewal, and it offered to turn on what was already on.
	it("names the reached pay-as-you-go limit, its next start and what the call was short of", async () => {
		mocks.getInferenceAdmissionReads.mockResolvedValue({
			...reads,
			entitlement: {
				...entitlement,
				effectivePeriod: {
					startsAt: "2026-08-02T00:00:00.000Z",
					endsAt: "2026-08-02T23:00:00.000Z",
				},
				limits: { ...entitlement.limits, includedMonthlyCredits: 0 },
			},
		});
		mocks.priceWithPlanFx.mockReturnValue({
			credits: 40,
			creditsFor: (_output: number, input?: number) => (input === 0 ? 2 : 19),
		});
		mocks.wallet.mockResolvedValue({
			allowed: false,
			code: "monthly_credit_limit_reached",
			limit: {
				periodEnd: "2026-09-02T00:00:00.000Z",
				status: "active",
				includedCredits: 0,
				payAsYouGoLimitMicros: 1_000_000,
				leftCredits: 15,
			},
		});
		const decision = await admit({ userId: "user-1" }, { capsOutput: true });
		expect(decision).toMatchObject({
			allowed: false,
			shortfall: { leftCredits: 15, neededCredits: 19, outputCredits: 2 },
		});
		expect(decision).not.toHaveProperty("limit");
		const message = decision.allowed ? "" : decision.message;
		expect(message).toContain(
			"Only 15 credits are left under the monthly pay-as-you-go limit of €1, and this needs at least 19.",
		);
		expect(message).toContain("raise the limit or buy a credit pack");
		expect(message).toContain("starts again on September 2, 2026 (UTC)");
		expect(message).not.toMatch(/turn on pay-as-you-go|August/);
	});

	it("writes no second fence and releases nothing when a retry's fence exists", async () => {
		mocks.wallet.mockResolvedValueOnce({
			allowed: true,
			holdId: "earlier-hold",
			credits: 2,
			expiresAt: "2026-08-02T12:00:20.000Z",
			replayed: true,
		});
		expect(await admitExecution(true)).toMatchObject({
			allowed: true,
			reservationId: "earlier-hold",
			expiresAt: "2026-08-02T12:00:20.000Z",
			estimatedCredits: 2,
		});
		expect(mocks.insertExecution).not.toHaveBeenCalled();
		expect(mocks.wallet).toHaveBeenCalledExactlyOnceWith(
			"org-1",
			"hold",
			expect.any(Object),
		);
	});

	it.each([
		[
			"refuses the fence",
			async () => ({ meta: { changes: 0 } }),
			/dispatch guard/,
		],
		[
			"throws",
			async () => {
				throw new Error("D1 unavailable");
			},
			/D1 unavailable/,
		],
	] as const)(
		"releases the hold when the guarded insert %s",
		async (_label, insert, error) => {
			mocks.insertExecution.mockImplementationOnce(insert);
			await expect(admitExecution()).rejects.toThrow(error);
			expect(mocks.wallet).toHaveBeenLastCalledWith("org-1", "release", {
				holdId: "original-hold",
			});
		},
	);
});
