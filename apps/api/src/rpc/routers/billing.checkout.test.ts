/**
 * Checkout resolves every Stripe price by lookup key in both Stripe modes, so
 * an installation needs no stored Stripe price ids.
 */

import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const stripe = vi.hoisted(() => ({
	prices: { list: vi.fn() },
	checkout: { sessions: { create: vi.fn() } },
	billingPortal: { sessions: { create: vi.fn() } },
}));
vi.mock("../../lib/stripe", () => ({ getStripe: async () => stripe }));

const storage = vi.hoisted(() => ({
	entitlement: vi.fn(),
	plan: vi.fn(),
	packs: vi.fn(),
	builders: vi.fn(),
	agents: vi.fn(),
}));
vi.mock("@tedix/db/queries/member-seats", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-seats")>()),
	countActiveBuilderSeats: storage.builders,
}));
vi.mock("@tedix/db/queries/billing/active-agents", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/active-agents")
	>()),
	listActiveBillingAgents: storage.agents,
}));
vi.mock("@tedix/db/queries/billing/entitlements", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/entitlements")
	>()),
	getBillingEntitlement: storage.entitlement,
}));
vi.mock("@tedix/db/queries/billing/plans", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/billing/plans")>()),
	getActiveBillingPlanByKey: storage.plan,
}));
vi.mock("@tedix/db/queries/billing/credit-top-ups", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-top-ups")
	>()),
	listActiveTopUpPacks: storage.packs,
}));

import { billingContractRouter } from "./billing";

const organizationId = "5eed0026-0000-4000-8000-000000000026";

function context(mode: "test" | "live"): BaseContext {
	return {
		authType: "user",
		organizationId,
		userRole: "owner",
		db: {},
		env: {
			ENVIRONMENT: "test",
			OS_URL: "https://os.example.test",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			TEDIX_STRIPE_MODE: mode,
			DB: {},
			STRIPE_SECRET_KEY: "sk_live_example",
			STRIPE_WEBHOOK_SECRET: "whsec_live",
			STRIPE_BILLING_PORTAL_CONFIGURATION_ID: "bpc_live",
			STRIPE_TEST_SECRET_KEY: "sk_test_example",
			STRIPE_TEST_WEBHOOK_SECRET: "whsec_test",
			STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID: "bpc_test",
		},
		headers: new Headers(),
		url: new URL("https://api.example.test/rpc/billing"),
		user: {
			sub: "owner",
			permissions: ["billing:read", "billing:manage"],
			roles: [],
		},
	} as unknown as BaseContext;
}

function planRow(planKey: string, offersPayAsYouGo: boolean) {
	return {
		id: `${planKey}-credits-v1`,
		planKey,
		name: planKey,
		allowOverage: offersPayAsYouGo,
		metadata: { stripeCatalogVersion: 7 },
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	stripe.prices.list.mockImplementation(
		async ({ lookup_keys }: { lookup_keys: string[] }) => ({
			data: [{ id: `price_for_${lookup_keys[0]}` }],
		}),
	);
	stripe.checkout.sessions.create.mockResolvedValue({
		id: "cs_1",
		url: "https://checkout.stripe.com/c/cs_1",
	});
	storage.entitlement.mockResolvedValue({
		account: {
			status: "active",
			billingMode: "trial",
			periodStart: "2026-12-01T00:00:00.000Z",
			periodEnd: "2027-01-01T00:00:00.000Z",
			stripeEnvironment: null,
			stripeCustomerId: null,
			stripeSubscriptionId: null,
		},
		plan: { allowOverage: false },
	});
});

describe("subscription checkout", () => {
	for (const mode of ["test", "live"] as const) {
		it(`resolves plan and pay-as-you-go prices by lookup key (${mode})`, async () => {
			storage.plan.mockResolvedValue(planRow("growth", true));
			const client = createRouterClient(billingContractRouter, {
				context: context(mode),
			});

			const result = await client.createCheckout({
				tier: "growth",
				interval: "year",
			});

			expect(result.stripeEnvironment).toBe(mode);
			expect(
				stripe.prices.list.mock.calls.map(([params]) => params.lookup_keys),
			).toEqual([["tedix_growth_year_v7"], ["tedix_credits_payg_eur_v1"]]);
			const [params] = stripe.checkout.sessions.create.mock.calls[0];
			expect(params.line_items).toEqual([
				{ price: "price_for_tedix_growth_year_v7", quantity: 1 },
				{ price: "price_for_tedix_credits_payg_eur_v1" },
			]);
		});
	}

	it("collects the business declaration, address and tax ID at checkout", async () => {
		storage.plan.mockResolvedValue(planRow("growth", true));
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});

		await client.createCheckout({ tier: "growth", interval: "month" });

		const [params] = stripe.checkout.sessions.create.mock.calls[0];
		expect(params.billing_address_collection).toBe("required");
		expect(params.tax_id_collection).toEqual({ enabled: true });
		expect(params.custom_text.submit.message).toContain("§ 14 BGB");
		expect(params.custom_text.submit.message).toContain("§ 19 UStG");
		expect(params.consent_collection).toBeUndefined();
	});

	it("omits pay-as-you-go for a plan that does not offer it (live)", async () => {
		storage.plan.mockResolvedValue(planRow("enterprise", false));
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});

		await client.createCheckout({ tier: "enterprise", interval: "month" });

		expect(
			stripe.prices.list.mock.calls.map(([params]) => params.lookup_keys),
		).toEqual([["tedix_enterprise_month_v7"]]);
		const [params] = stripe.checkout.sessions.create.mock.calls[0];
		expect(params.line_items).toEqual([
			{ price: "price_for_tedix_enterprise_month_v7", quantity: 1 },
		]);
	});

	it.each([
		{ tier: "solo", builders: 1, billableBuilders: 0, activeAgents: 1 },
		{ tier: "startup", builders: 4, billableBuilders: 4, activeAgents: 2 },
		{ tier: "agency", builders: 12, billableBuilders: 12, activeAgents: 0 },
	] as const)(
		"uses the catalog v5 quantities for $tier",
		async ({ tier, builders, billableBuilders, activeAgents }) => {
			const solo = tier === "solo";
			storage.plan.mockResolvedValue({
				...planRow(tier, true),
				metadata: {
					stripeCatalogVersion: 5,
					pricing: {
						perOrganizationMicros: null,
						builderSeatMicros: solo ? 0 : 10_000_000,
						includedBuilderSeats: solo ? 1 : 0,
						maxBuilderSeats: solo ? 1 : null,
						activeAgentMicros: 15_000_000,
						activeAgentVolume: null,
						maxActiveAgents: solo ? 3 : null,
						freeRoles: ["approver", "viewer"],
					},
				},
			});
			storage.builders.mockResolvedValue(builders);
			storage.agents.mockResolvedValue(Array.from({ length: activeAgents }));
			const client = createRouterClient(billingContractRouter, {
				context: context("test"),
			});

			await client.createCheckout({ tier });

			expect(storage.builders).toHaveBeenCalledWith(
				expect.anything(),
				organizationId,
			);
			expect(storage.agents).toHaveBeenCalledWith(expect.anything(), {
				organizationId,
				periodStart: "2026-12-01T00:00:00.000Z",
				periodEnd: "2027-01-01T00:00:00.000Z",
			});
			const [params] = stripe.checkout.sessions.create.mock.calls[0];
			expect(params.mode).toBe("subscription");
			expect(params.line_items).toEqual([
				{ price: `price_for_tedix_${tier}_month_v5`, quantity: 1 },
				...(billableBuilders
					? [
							{
								price: `price_for_tedix_${tier}_builder_seat_month_v5`,
								quantity: billableBuilders,
							},
						]
					: []),
				...(activeAgents
					? [
							{
								price: `price_for_tedix_${tier}_active_agent_month_v5`,
								quantity: activeAgents,
							},
						]
					: []),
				{ price: "price_for_tedix_credits_payg_eur_v1" },
			]);
		},
	);

	it("fails when the Stripe account has no price for the lookup key", async () => {
		storage.plan.mockResolvedValue(planRow("business", true));
		stripe.prices.list.mockResolvedValue({ data: [] });
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});

		await expect(
			client.createCheckout({ tier: "business", interval: "month" }),
		).rejects.toThrow(
			"Stripe has no active price with lookup key tedix_business_month_v7",
		);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
});

describe("credit top-up checkout", () => {
	it("resolves the pack price by lookup key in live mode", async () => {
		storage.packs.mockResolvedValue([
			{
				id: "credits-1000-live-v1",
				packKey: "credits-1000",
				credits: 1_000,
				priceMicros: 10_000_000,
				stripeLookupKey: "tedix_credits_1000_eur_v1",
			},
		]);
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});

		await client.createTopUpCheckout({ packKey: "credits-1000" });

		const [params] = stripe.checkout.sessions.create.mock.calls[0];
		expect(params.mode).toBe("payment");
		expect(params.line_items).toEqual([
			{ price: "price_for_tedix_credits_1000_eur_v1", quantity: 1 },
		]);
		expect(params.metadata).toMatchObject({
			checkoutKind: "credit_top_up",
			packVersionId: "credits-1000-live-v1",
		});
	});

	it("refuses a pack that is not on sale", async () => {
		storage.packs.mockResolvedValue([]);
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});
		await expect(
			client.createTopUpCheckout({ packKey: "credits-999" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
});

describe("Stripe billing portal", () => {
	it.each([
		{ stripeCustomerId: null, stripeEnvironment: "live" },
		{ stripeCustomerId: "cus_test", stripeEnvironment: "test" },
	])(
		"requires a customer in the active Stripe environment (%j)",
		async (account) => {
			storage.entitlement.mockResolvedValue({ account });
			const client = createRouterClient(billingContractRouter, {
				context: context("live"),
			});

			await expect(client.createPortal({})).rejects.toMatchObject({
				code: "CONFLICT",
				message: "No active subscription. Subscribe first.",
			});
			expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
		},
	);
});

describe("Stripe return URLs", () => {
	const external = "https://evil.example.com/admin/billing";

	beforeEach(() => {
		storage.plan.mockResolvedValue(planRow("growth", true));
		storage.packs.mockResolvedValue([
			{
				id: "credits-1000-live-v1",
				packKey: "credits-1000",
				stripeLookupKey: "tedix_credits_1000_eur_v1",
			},
		]);
		stripe.billingPortal.sessions.create.mockResolvedValue({
			url: "https://billing.stripe.com/p/session_1",
		});
	});

	it.each([
		external,
		"https://acme.os.example.test/admin/billing?tab=plan",
		"https://os.example.test.evil.example.com/",
		"https://a.b.os.example.test/",
		"http://os.example.test/admin/billing",
		"https://os.example.test:8443/admin/billing",
	])("refuses %s before creating a Stripe session", async (url) => {
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});

		await expect(
			client.createCheckout({ tier: "growth", successUrl: url }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client.createTopUpCheckout({ packKey: "credits-1000", cancelUrl: url }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(client.createPortal({ returnUrl: url })).rejects.toMatchObject(
			{ code: "BAD_REQUEST" },
		);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
		expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
	});

	it("passes configured OS origin URLs to Stripe", async () => {
		storage.entitlement.mockResolvedValue({
			account: {
				status: "trial",
				stripeEnvironment: "live",
				stripeCustomerId: "cus_1",
				stripeSubscriptionId: null,
			},
			plan: { allowOverage: false },
		});
		const client = createRouterClient(billingContractRouter, {
			context: context("live"),
		});
		const billing = "https://os.example.test/admin/billing";
		const success = `${billing}?checkout=success`;
		const cancel = `${billing}?checkout=cancelled`;

		await client.createCheckout({
			tier: "growth",
			successUrl: success,
			cancelUrl: cancel,
		});
		await client.createTopUpCheckout({
			packKey: "credits-1000",
			successUrl: success,
			cancelUrl: cancel,
		});
		await client.createPortal({ returnUrl: billing });

		const [subscription, topUp] = stripe.checkout.sessions.create.mock.calls;
		expect(subscription[0]).toMatchObject({
			success_url: success,
			cancel_url: cancel,
		});
		expect(topUp[0]).toMatchObject({
			success_url: success,
			cancel_url: cancel,
		});
		expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({ return_url: billing }),
		);
	});
});
