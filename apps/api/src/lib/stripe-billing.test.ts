import type { BillingPlanVersion } from "@tedix/db/schema/billing";
import type Stripe from "stripe";
import { describe, expect, it } from "vite-plus/test";
import {
	planFromStripePriceLookupKey,
	resolveStripeSubscriptionPlan,
	stripeCheckoutIdempotencyKey,
} from "./stripe-billing";

function item(
	id: string,
	lookupKey: string | null,
	start: number,
	end: number,
): Stripe.SubscriptionItem {
	return {
		id,
		current_period_start: start,
		current_period_end: end,
		price: { id: `price_${id}`, lookup_key: lookupKey },
	} as Stripe.SubscriptionItem;
}

describe("Stripe billing helpers", () => {
	it("resolves the licensed plan even when the metered item is first", async () => {
		const metered = item("si_metered", "tedix_token_overage_v4", 1, 2);
		const licensed = item("si_plan", "tedix_growth_year_v3", 100, 200);
		const subscription = {
			items: { data: [metered, licensed] },
		} as Stripe.Subscription;
		const plan = {
			id: "growth-v2",
			planKey: "growth",
		} as BillingPlanVersion;

		const resolved = await resolveStripeSubscriptionPlan(
			subscription,
			async (planKey, catalogVersion) =>
				planKey === "growth" && catalogVersion === 3 ? plan : null,
		);

		expect(resolved).toEqual({ plan, item: licensed });
	});

	it("reads the plan only from a plan price lookup key", () => {
		expect(planFromStripePriceLookupKey("tedix_business_month_v3")).toEqual({
			planKey: "business",
			stripeCatalogVersion: 3,
		});
		expect(planFromStripePriceLookupKey("tedix_token_overage_v4")).toBeNull();
		expect(planFromStripePriceLookupKey("tedix_growth_week_v3")).toBeNull();
		// Seat and agent prices sit beside the plan price but never name a plan.
		expect(
			planFromStripePriceLookupKey("tedix_startup_builder_seat_month_v5"),
		).toBeNull();
		expect(
			planFromStripePriceLookupKey("tedix_startup_active_agent_month_v5"),
		).toBeNull();
		expect(planFromStripePriceLookupKey(null)).toBeNull();
	});

	it("deduplicates identical checkout requests within a 30-minute bucket", async () => {
		const input = {
			organizationId: "org-1",
			planVersionId: "growth-v2",
			lineItems: [
				{ price: "price_monthly", quantity: 1 },
				{ price: "price_payg" },
			],
			customerId: undefined,
			interval: "month" as const,
			payAsYouGoMonthlyCapMicros: 50_000_000,
			successUrl: "https://acme.os.tedix.dev/success",
			cancelUrl: "https://acme.os.tedix.dev/cancel",
			nowMs: 1_800_001,
		};
		const first = await stripeCheckoutIdempotencyKey(input);
		const duplicate = await stripeCheckoutIdempotencyKey(input);
		const nextBucket = await stripeCheckoutIdempotencyKey({
			...input,
			nowMs: input.nowMs + 30 * 60 * 1_000,
		});
		const differentQuantity = await stripeCheckoutIdempotencyKey({
			...input,
			lineItems: [
				{ price: "price_monthly", quantity: 2 },
				{ price: "price_payg" },
			],
		});
		// Stripe refuses a reused key whose session details differ.
		const differentLimit = await stripeCheckoutIdempotencyKey({
			...input,
			payAsYouGoMonthlyCapMicros: null,
		});
		expect(duplicate).toBe(first);
		expect(differentLimit).not.toBe(first);
		expect(nextBucket).not.toBe(first);
		expect(differentQuantity).not.toBe(first);
	});
});
