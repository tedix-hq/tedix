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
	organization: vi.fn(),
	domain: vi.fn(),
}));
vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationProfile: storage.organization,
}));
vi.mock("@tedix/db/queries/organization-domains", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-domains")
	>()),
	getOrganizationDomain: storage.domain,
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
vi.mock("@tedix/db/queries/billing/top-up-packs", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/top-up-packs")
	>()),
	listActiveTopUpPacks: storage.packs,
}));

import { billingContractRouter } from "./billing";

const organizationId = "5eed0026-0000-4000-8000-000000000026";
const secondOrganizationId = "5eed0027-0000-4000-8000-000000000027";

function context(
	mode: "test" | "live",
	request: { organizationId?: string; origin?: string; email?: string } = {},
): BaseContext {
	return {
		authType: "user",
		organizationId: request.organizationId ?? organizationId,
		userRole: "owner",
		db: {},
		env: {
			ENVIRONMENT: "test",
			OS_URL: "https://os.example.test",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
			TEDIX_STRIPE_MODE: mode,
			DB: {},
			STRIPE_SECRET_KEY: "sk_live_example",
			STRIPE_WEBHOOK_SECRET: "whsec_live",
			STRIPE_BILLING_PORTAL_CONFIGURATION_ID: "bpc_live",
			STRIPE_TEST_SECRET_KEY: "sk_test_example",
			STRIPE_TEST_WEBHOOK_SECRET: "whsec_test",
			STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID: "bpc_test",
		},
		headers: new Headers(request.origin ? { Origin: request.origin } : {}),
		url: new URL("https://api.example.test/rpc/billing"),
		user: {
			sub: "owner",
			email: request.email,
			permissions: ["billing:read", "billing:manage"],
			roles: [],
		},
	} as unknown as BaseContext;
}

function client(mode: "test" | "live" = "live") {
	return createRouterClient(billingContractRouter, { context: context(mode) });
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

const pack = {
	id: "credits-1000-live-v1",
	packKey: "credits-1000",
	credits: 1_000,
	priceMicros: 10_000_000,
	stripeLookupKey: "tedix_credits_1000_eur_v1",
};

function checkoutParams(call = 0) {
	return stripe.checkout.sessions.create.mock.calls[call][0];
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
	stripe.billingPortal.sessions.create.mockResolvedValue({
		url: "https://billing.stripe.com/p/session_1",
	});
	storage.plan.mockResolvedValue(planRow("growth", true));
	storage.packs.mockResolvedValue([pack]);
	storage.organization.mockImplementation(async (_db: unknown, id: string) => ({
		id,
		slug: id === secondOrganizationId ? "personal" : "acme",
	}));
	storage.domain.mockResolvedValue(null);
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

const payAsYouGo = { price: "price_for_tedix_credits_payg_eur_v1" };

describe("subscription checkout", () => {
	it.each([
		{
			mode: "test",
			tier: "growth",
			payg: true,
			lineItems: [
				{ price: "price_for_tedix_growth_year_v7", quantity: 1 },
				payAsYouGo,
			],
		},
		{
			mode: "live",
			tier: "growth",
			payg: true,
			lineItems: [
				{ price: "price_for_tedix_growth_year_v7", quantity: 1 },
				payAsYouGo,
			],
		},
		{
			mode: "live",
			tier: "enterprise",
			payg: false,
			lineItems: [{ price: "price_for_tedix_enterprise_year_v7", quantity: 1 }],
		},
	] as const)(
		"resolves $tier prices by lookup key ($mode, pay-as-you-go=$payg)",
		async ({ mode, tier, payg, lineItems }) => {
			storage.plan.mockResolvedValue(planRow(tier, payg));

			const result = await client(mode).createCheckout({
				tier,
				interval: "year",
			});

			expect(result.stripeEnvironment).toBe(mode);
			expect(checkoutParams().line_items).toEqual(lineItems);
		},
	);

	it("collects the business declaration, address and tax ID at checkout", async () => {
		await client().createCheckout({ tier: "growth", interval: "month" });

		const params = checkoutParams();
		expect(params.billing_address_collection).toBe("required");
		expect(params.tax_id_collection).toEqual({ enabled: true });
		expect(params.custom_text.submit.message).toContain("§ 14 BGB");
		expect(params.custom_text.submit.message).toContain("§ 19 UStG");
	});

	it.each([
		{
			tier: "solo",
			builders: 1,
			activeAgents: 1,
			usage: [
				{ price: "price_for_tedix_solo_active_agent_month_v5", quantity: 1 },
			],
		},
		{
			tier: "startup",
			builders: 4,
			activeAgents: 2,
			usage: [
				{ price: "price_for_tedix_startup_builder_seat_month_v5", quantity: 4 },
				{ price: "price_for_tedix_startup_active_agent_month_v5", quantity: 2 },
			],
		},
	] as const)(
		"bills this organization's catalog v5 seats and agents for $tier",
		async ({ tier, builders, activeAgents, usage }) => {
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
			storage.agents.mockResolvedValue(
				Array.from({ length: activeAgents }, (_, i) => ({
					name: `Agent ${i}`,
				})),
			);

			await client("test").createCheckout({ tier });

			expect(storage.builders).toHaveBeenCalledWith(
				expect.anything(),
				organizationId,
			);
			expect(storage.agents).toHaveBeenCalledWith(expect.anything(), {
				organizationId,
				periodStart: "2026-12-01T00:00:00.000Z",
				periodEnd: "2027-01-01T00:00:00.000Z",
			});
			expect(checkoutParams().line_items).toEqual([
				{ price: `price_for_tedix_${tier}_month_v5`, quantity: 1 },
				...usage,
				payAsYouGo,
			]);
		},
	);

	// The step before Stripe names what Checkout will ask for today.
	it("previews the amount due today from the prices and quantities Checkout sends", async () => {
		storage.plan.mockResolvedValue({
			...planRow("startup", true),
			name: "Startup",
			monthlyPriceMicros: 49_000_000,
			currency: "eur",
			metadata: {
				stripeCatalogVersion: 5,
				pricing: {
					perOrganizationMicros: null,
					builderSeatMicros: 10_000_000,
					includedBuilderSeats: 0,
					maxBuilderSeats: null,
					activeAgentMicros: 15_000_000,
					activeAgentVolume: null,
					maxActiveAgents: null,
					freeRoles: ["approver", "viewer"],
				},
			},
		});
		storage.builders.mockResolvedValue(2);
		storage.agents.mockResolvedValue([{ id: "t1", name: "My Tedi" }]);
		const amounts: Record<string, number> = {
			tedix_startup_month_v5: 4_900,
			tedix_startup_builder_seat_month_v5: 1_000,
			tedix_startup_active_agent_month_v5: 1_500,
		};
		stripe.prices.list.mockImplementation(
			async ({ lookup_keys }: { lookup_keys: string[] }) => ({
				data: [
					{
						id: `price_for_${lookup_keys[0]}`,
						currency: "eur",
						billing_scheme: "per_unit",
						unit_amount: amounts[lookup_keys[0]!] ?? null,
					},
				],
			}),
		);

		const preview = await client("test").previewCheckout({ tier: "startup" });
		await client("test").createCheckout({ tier: "startup" });

		expect(preview).toEqual({
			planName: "Startup",
			currency: "eur",
			dueTodayMinor: 8_400,
			lines: [
				{ kind: "plan", quantity: 1, amountMinor: 4_900 },
				{ kind: "builder_seat", quantity: 2, amountMinor: 2_000 },
				{ kind: "active_agent", quantity: 1, amountMinor: 1_500 },
			],
			activeAgents: ["My Tedi"],
			payAsYouGo: true,
		});
		expect(checkoutParams().line_items).toEqual([
			{ price: "price_for_tedix_startup_month_v5", quantity: 1 },
			{ price: "price_for_tedix_startup_builder_seat_month_v5", quantity: 2 },
			{ price: "price_for_tedix_startup_active_agent_month_v5", quantity: 1 },
			payAsYouGo,
		]);
	});

	// Without a card, Solo's AI use up to the chosen limit could not be charged.
	it.each([
		{ activeAgents: 0, collection: "always" },
		{ activeAgents: 1, collection: "if_required" },
	])(
		"asks for a card on Solo with $activeAgents active agents: $collection",
		async ({ activeAgents, collection }) => {
			storage.plan.mockResolvedValue({
				...planRow("solo", true),
				monthlyPriceMicros: 0,
				metadata: {
					stripeCatalogVersion: 5,
					pricing: {
						perOrganizationMicros: null,
						builderSeatMicros: 0,
						includedBuilderSeats: 1,
						maxBuilderSeats: 1,
						activeAgentMicros: 15_000_000,
						activeAgentVolume: null,
						maxActiveAgents: 3,
						freeRoles: ["approver", "viewer"],
					},
				},
			});
			storage.builders.mockResolvedValue(1);
			storage.agents.mockResolvedValue(
				Array.from({ length: activeAgents }, (_, i) => ({
					name: `Agent ${i}`,
				})),
			);

			await client("test").createCheckout({ tier: "solo" });

			expect(checkoutParams()).toMatchObject({
				allow_promotion_codes: true,
				payment_method_collection: collection,
			});
		},
	);

	it("refuses an AI limit on a plan without pay-as-you-go", async () => {
		storage.plan.mockResolvedValue(planRow("enterprise", false));
		await expect(
			client().createCheckout({
				tier: "enterprise",
				payAsYouGoMonthlyCapMicros: 50_000_000,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it("fails when the Stripe account has no price for the lookup key", async () => {
		stripe.prices.list.mockResolvedValue({ data: [] });

		await expect(
			client().createCheckout({ tier: "growth", interval: "month" }),
		).rejects.toThrow(
			"Stripe has no active price with lookup key tedix_growth_month_v7",
		);
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
});

describe("credit top-up checkout", () => {
	it("resolves the pack price by lookup key and records the pack version", async () => {
		await client().createTopUpCheckout({ packKey: "credits-1000" });

		const params = checkoutParams();
		expect(params.mode).toBe("payment");
		expect(params.line_items).toEqual([
			{ price: "price_for_tedix_credits_1000_eur_v1", quantity: 1 },
		]);
		expect(params.metadata).toMatchObject({
			checkoutKind: "credit_top_up",
			packVersionId: "credits-1000-live-v1",
		});
		// Credits are granted only when the full pack price was paid.
		expect(params).not.toHaveProperty("allow_promotion_codes");
	});

	it("refuses a pack that is not on sale", async () => {
		storage.packs.mockResolvedValue([]);
		await expect(
			client().createTopUpCheckout({ packKey: "credits-999" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
});

describe.each([
	{
		name: "plan",
		open: (api: ReturnType<typeof client>) =>
			api.createCheckout({ tier: "growth" }),
	},
	{
		name: "credit pack",
		open: (api: ReturnType<typeof client>) =>
			api.createTopUpCheckout({ packKey: pack.packKey }),
	},
])("$name checkout email", ({ open }) => {
	function openAs(email?: string) {
		return open(
			createRouterClient(billingContractRouter, {
				context: context("live", { email }),
			}),
		);
	}

	it("prefills the signed-in email and reuses the key only for identical requests", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
			const email = "owner@example.test";
			await openAs(); // Same Stripe parameters as a checkout before email prefill.
			const result = await openAs(email);
			vi.setSystemTime(new Date("2026-12-28T12:05:00Z"));
			await expect(openAs(email)).resolves.toEqual(result);
			await openAs("other-admin@example.test");

			expect(checkoutParams(0).customer_email).toBeUndefined();
			expect(checkoutParams(1).customer_email).toBe(email);
			expect(checkoutParams(1).customer).toBeUndefined();
			const [withoutEmail, first, retry, otherAdmin] =
				stripe.checkout.sessions.create.mock.calls;
			expect(retry).toEqual(first);
			expect(first[1].idempotencyKey).not.toBe(withoutEmail[1].idempotencyKey);
			expect(otherAdmin[1].idempotencyKey).not.toBe(first[1].idempotencyKey);
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves the existing Stripe customer's email to Stripe", async () => {
		storage.entitlement.mockResolvedValue({
			account: {
				status: "trial",
				stripeEnvironment: "live",
				stripeCustomerId: "cus_1",
			},
		});

		await openAs("owner@example.test");

		const params = checkoutParams();
		expect(params.customer).toBe("cus_1");
		expect(params.customer_email).toBeUndefined();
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

			await expect(client().createPortal({})).rejects.toMatchObject({
				code: "CONFLICT",
				message: "No active subscription. Subscribe first.",
			});
			expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
		},
	);
});

describe("default Stripe return address", () => {
	const customDomain = (status: string) => ({
		hostname: "work.acme.example",
		status,
		providerHostnameId: "hostname_1",
	});

	it.each([
		{
			name: "the slug host",
			origin: "https://acme.os.example.test",
			host: "https://acme.os.example.test",
		},
		{
			name: "the same person's second organization",
			organizationId: secondOrganizationId,
			origin: "https://personal.os.example.test",
			host: "https://personal.os.example.test",
		},
		{
			name: "the active custom domain",
			domain: customDomain("active"),
			host: "https://work.acme.example",
		},
		{
			name: "the slug host the person is signed in on beside a custom domain",
			domain: customDomain("active"),
			origin: "https://acme.os.example.test",
			host: "https://acme.os.example.test",
		},
		{
			name: "the slug host while the custom domain is pending",
			domain: customDomain("pending"),
			origin: "https://work.acme.example",
			host: "https://acme.os.example.test",
		},
		{
			name: "its own host when the request names another organization's",
			origin: "https://personal.os.example.test",
			host: "https://acme.os.example.test",
		},
		{
			name: "its own host when the request names a foreign site",
			origin: "https://evil.example.com",
			host: "https://acme.os.example.test",
		},
	])("is $name", async ({ host, domain, ...request }) => {
		storage.domain.mockResolvedValue(domain ?? null);
		storage.entitlement.mockResolvedValue({
			account: {
				status: "trial",
				stripeEnvironment: "live",
				stripeCustomerId: "cus_1",
				stripeSubscriptionId: null,
			},
			plan: { allowOverage: false },
		});
		const api = createRouterClient(billingContractRouter, {
			context: context("live", request),
		});

		await api.createCheckout({ tier: "growth" });
		await api.createTopUpCheckout({ packKey: "credits-1000" });
		await api.createPortal({});

		const billing = `${host}/admin/billing`;
		expect(checkoutParams(0)).toMatchObject({
			success_url: `${billing}?checkout=success`,
			cancel_url: `${billing}?checkout=cancelled`,
		});
		expect(checkoutParams(1)).toMatchObject({
			success_url: `${billing}?checkout=topup-success`,
			cancel_url: `${billing}?checkout=topup-cancelled`,
		});
		expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({ return_url: billing }),
		);
	});
});

describe("Stripe return URLs", () => {
	it.each([
		"https://evil.example.com/admin/billing",
		"https://acme.os.example.test/admin/billing?tab=plan",
		"https://os.example.test.evil.example.com/",
		"https://a.b.os.example.test/",
		"http://os.example.test/admin/billing",
		"https://os.example.test:8443/admin/billing",
	])("refuses %s before creating a Stripe session", async (url) => {
		const api = client();

		await expect(
			api.createCheckout({ tier: "growth", successUrl: url }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			api.createTopUpCheckout({ packKey: "credits-1000", cancelUrl: url }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(api.createPortal({ returnUrl: url })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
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
		const api = client();
		const billing = "https://os.example.test/admin/billing";
		const urls = {
			successUrl: `${billing}?checkout=success`,
			cancelUrl: `${billing}?checkout=cancelled`,
		};
		const stripeUrls = {
			success_url: urls.successUrl,
			cancel_url: urls.cancelUrl,
		};

		await api.createCheckout({ tier: "growth", ...urls });
		await api.createTopUpCheckout({ packKey: "credits-1000", ...urls });
		await api.createPortal({ returnUrl: billing });

		expect(checkoutParams(0)).toMatchObject(stripeUrls);
		expect(checkoutParams(1)).toMatchObject(stripeUrls);
		expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith(
			expect.objectContaining({ return_url: billing }),
		);
	});
});
