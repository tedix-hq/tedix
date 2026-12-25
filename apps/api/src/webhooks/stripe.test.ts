import { Hono } from "hono";
import type Stripe from "stripe";
import { describe, expect, it } from "vite-plus/test";
import { registerWebhookRoutes } from "../http/webhook-routes";
import { stripeEventEntityKey } from "./stripe-event";
import { stripeSubscriptionHasActiveEntitlement } from "./stripe-subscription-sync";
import { assertTopUpCheckoutPayment } from "./stripe-top-ups";

function paidCapacityCheckout(
	overrides: Partial<Stripe.Checkout.Session> = {},
): Stripe.Checkout.Session {
	return {
		id: "cs_capacity",
		mode: "payment",
		payment_status: "paid",
		amount_total: 2_500,
		currency: "eur",
		...overrides,
	} as Stripe.Checkout.Session;
}

function capacityLineItems(lookupKey: string): Stripe.ApiList<Stripe.LineItem> {
	return {
		object: "list",
		url: "/v1/checkout/sessions/cs_capacity/line_items",
		has_more: false,
		data: [
			{
				id: "li_capacity",
				object: "item",
				quantity: 1,
				amount_total: 2_500,
				price: {
					id: "price_capacity",
					lookup_key: lookupKey,
				} as Stripe.Price,
			} as Stripe.LineItem,
		],
	};
}

describe("credit top-up checkout verification", () => {
	const pack = {
		priceMicros: 25_000_000,
		currency: "eur",
		stripeLookupKey: "tedix_credits_2500_eur_v1",
	};

	it("rejects unpaid, amount-mismatched, and wrong-price sessions", () => {
		const lineItems = capacityLineItems(pack.stripeLookupKey);
		assertTopUpCheckoutPayment({
			session: paidCapacityCheckout(),
			pack,
			lineItems,
		});
		expect(() =>
			assertTopUpCheckoutPayment({
				session: paidCapacityCheckout({ payment_status: "unpaid" }),
				pack,
				lineItems,
			}),
		).toThrow();
		expect(() =>
			assertTopUpCheckoutPayment({
				session: paidCapacityCheckout({ amount_total: 2_499 }),
				pack,
				lineItems,
			}),
		).toThrow();
		expect(() =>
			assertTopUpCheckoutPayment({
				session: paidCapacityCheckout(),
				pack,
				lineItems: capacityLineItems("wrong_pack"),
			}),
		).toThrow();
	});
});

describe("Stripe settlement mode", () => {
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	registerWebhookRoutes(app);

	it.each([
		["disabled", "managed"],
		["co-located", "disabled"],
	])(
		"returns 404 without Stripe secrets for fleet mode %s and settlement mode %s",
		async (fleetMode, settlementMode) => {
			const response = await app.request(
				"/webhooks/stripe",
				{ method: "POST" },
				{
					CORE_DATABASE_URL: "postgres://unused/tedix",
					TEDIX_FLEET_AUTHORITY_MODE: fleetMode,
					TEDIX_BILLING_SETTLEMENT_MODE: settlementMode,
				} as CloudflareEnv,
			);
			expect(response.status).toBe(404);
		},
	);
});

function event(type: string, object: Record<string, unknown>): Stripe.Event {
	return {
		type,
		data: { object },
	} as unknown as Stripe.Event;
}

describe("stripeEventEntityKey", () => {
	it("lets a subscription deletion supersede an older checkout or update", () => {
		const checkout = event("checkout.session.completed", {
			id: "cs_1",
			subscription: "sub_123",
		});
		const updated = event("customer.subscription.updated", { id: "sub_123" });
		const deleted = event("customer.subscription.deleted", { id: "sub_123" });
		const otherSubscription = event("customer.subscription.updated", {
			id: "sub_456",
		});
		const deletionKey = stripeEventEntityKey(deleted);
		expect(stripeEventEntityKey(checkout)).toBe(deletionKey);
		expect(stripeEventEntityKey(updated)).toBe(deletionKey);
		expect(stripeEventEntityKey(otherSubscription)).not.toBe(deletionKey);
	});

	it("keeps an invoice from suppressing subscription changes or other invoices", () => {
		const subscriptionUpdate = event("customer.subscription.updated", {
			id: "sub_123",
		});
		const paymentFailed = event("invoice.payment_failed", {
			id: "in_9",
			subscription: "sub_123",
		});
		const otherInvoice = event("invoice.payment_failed", {
			id: "in_10",
			subscription: "sub_123",
		});
		const invoiceKey = stripeEventEntityKey(paymentFailed);
		expect(invoiceKey).not.toBe(stripeEventEntityKey(subscriptionUpdate));
		expect(invoiceKey).not.toBe(stripeEventEntityKey(otherInvoice));
	});
});

it("keeps cancelled and overdue subscriptions from qualifying for paid access", () => {
	expect(stripeSubscriptionHasActiveEntitlement("canceled")).toBe(false);
	expect(stripeSubscriptionHasActiveEntitlement("past_due")).toBe(false);
});
