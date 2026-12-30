/** Stripe price lookup and idempotency helpers for Checkout sessions. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { getStripe } from "../../../lib/stripe";
import { sha256Hex } from "@tedix/worker-kit/crypto";

export async function topUpCheckoutIdempotencyKey(input: {
	organizationId: string;
	packVersionId: string;
	priceId: string;
	stripeEnvironment: "test" | "live";
	customerId: string | undefined;
	customerEmail: string | undefined;
	successUrl: string;
	cancelUrl: string;
	nowMs: number;
}): Promise<string> {
	const bucket = Math.floor(input.nowMs / (30 * 60 * 1_000));
	return `tedix:credit-top-up-checkout:${await sha256Hex(
		[
			input.organizationId,
			input.packVersionId,
			input.priceId,
			input.stripeEnvironment,
			input.successUrl,
			input.cancelUrl,
			String(bucket),
			// Old keys did not distinguish new customers from existing ones.
			...(input.customerId || input.customerEmail
				? [JSON.stringify([input.customerId, input.customerEmail])]
				: []),
		].join("\n"),
	)}`;
}

type StripeClient = Awaited<ReturnType<typeof getStripe>>;
export type StripePrice = Awaited<
	ReturnType<StripeClient["prices"]["list"]>
>["data"][number];

export async function requireStripePrice(
	stripe: StripeClient,
	lookupKey: string,
): Promise<StripePrice> {
	const prices = await stripe.prices.list({
		active: true,
		lookup_keys: [lookupKey],
		limit: 1,
	});
	const price = prices.data[0];
	if (!price) {
		throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
			message: `Stripe has no active price with lookup key ${lookupKey}`,
		});
	}
	return price;
}

export async function requireStripePriceByLookupKey(
	stripe: StripeClient,
	lookupKey: string,
): Promise<string> {
	return (await requireStripePrice(stripe, lookupKey)).id;
}
