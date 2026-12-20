/** Stripe price lookup and idempotency helpers for Checkout sessions. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { getStripe } from "../../../lib/stripe";

export async function topUpCheckoutIdempotencyKey(input: {
	organizationId: string;
	packVersionId: string;
	priceId: string;
	stripeEnvironment: "test" | "live";
	successUrl: string;
	cancelUrl: string;
	nowMs: number;
}): Promise<string> {
	const bucket = Math.floor(input.nowMs / (30 * 60 * 1_000));
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			[
				input.organizationId,
				input.packVersionId,
				input.priceId,
				input.stripeEnvironment,
				input.successUrl,
				input.cancelUrl,
				String(bucket),
			].join("\n"),
		),
	);
	return `tedix:credit-top-up-checkout:${Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("")}`;
}

export async function requireStripePriceByLookupKey(
	stripe: Awaited<ReturnType<typeof getStripe>>,
	lookupKey: string,
): Promise<string> {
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
	return price.id;
}
