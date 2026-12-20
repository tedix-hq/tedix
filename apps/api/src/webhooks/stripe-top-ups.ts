import type { StripeEnvironment } from "@tedix/api-contract/schemas/billing";
import { TOP_UP_VALID_MONTHS } from "@tedix/api-contract/utils/credit-pricing";
import type { DbClient } from "@tedix/db/client";
import {
	forfeitRefundedTopUp,
	grantTopUpCredits,
} from "@tedix/db/queries/billing/credit-top-ups";
import { getTopUpPackVersion } from "@tedix/db/queries/billing/top-up-packs";
import { linkBillingAccountStripeCustomerIfUnbound } from "@tedix/db/queries/billing/billing-accounts";
import type Stripe from "stripe";

export function assertTopUpCheckoutPayment(input: {
	session: Stripe.Checkout.Session;
	pack: {
		priceMicros: number;
		currency: string;
		stripeLookupKey: string | null;
	};
	lineItems: Stripe.ApiList<Stripe.LineItem>;
}): void {
	if (
		input.session.mode !== "payment" ||
		input.session.payment_status !== "paid"
	) {
		throw new Error(`Checkout session ${input.session.id} is not paid`);
	}
	if (
		!Number.isSafeInteger(input.pack.priceMicros) ||
		input.pack.priceMicros < 0
	) {
		throw new Error("Credit top-up pack has an invalid price");
	}
	if (input.pack.priceMicros % 10_000 !== 0) {
		throw new Error("Credit top-up pack price must resolve to whole cents");
	}
	const expectedAmount = input.pack.priceMicros / 10_000;
	if (
		input.session.amount_total !== expectedAmount ||
		input.session.currency?.toLowerCase() !== input.pack.currency.toLowerCase()
	) {
		throw new Error(`Checkout session ${input.session.id} amount mismatch`);
	}
	if (input.lineItems.data.length !== 1) {
		throw new Error(
			`Checkout session ${input.session.id} must contain one line item`,
		);
	}
	const item = input.lineItems.data[0];
	const price = item?.price;
	const priceMatches = Boolean(
		input.pack.stripeLookupKey &&
		price?.lookup_key === input.pack.stripeLookupKey,
	);
	if (
		item?.quantity !== 1 ||
		!priceMatches ||
		item.amount_total !== expectedAmount
	) {
		throw new Error(`Checkout session ${input.session.id} price mismatch`);
	}
}

export async function handleCreditTopUpCheckoutCompleted(
	db: DbClient,
	stripe: Stripe,
	session: Stripe.Checkout.Session,
	stripeEnvironment: StripeEnvironment,
): Promise<void> {
	const organizationId = session.metadata?.organizationId;
	const packVersionId = session.metadata?.packVersionId;
	if (!organizationId || !packVersionId) {
		throw new Error(
			`Checkout session ${session.id} is missing top-up metadata`,
		);
	}
	if (session.metadata?.stripeEnvironment !== stripeEnvironment) {
		throw new Error(`Checkout session ${session.id} environment mismatch`);
	}
	const pack = await getTopUpPackVersion(db, {
		id: packVersionId,
		stripeEnvironment,
	});
	if (!pack) {
		throw new Error(
			`Checkout session ${session.id} references an unknown pack`,
		);
	}
	const lineItems = await stripe.checkout.sessions.listLineItems(session.id, {
		limit: 2,
	});
	assertTopUpCheckoutPayment({ session, pack, lineItems });
	const now = new Date();
	const expiresAt = new Date(now);
	expiresAt.setUTCMonth(expiresAt.getUTCMonth() + TOP_UP_VALID_MONTHS);
	const paymentIntent =
		typeof session.payment_intent === "string"
			? session.payment_intent
			: session.payment_intent?.id;
	await grantTopUpCredits(db, {
		id: crypto.randomUUID(),
		organizationId,
		credits: pack.credits,
		sourceType: "stripe_checkout",
		sourceRef: session.id,
		packVersionId: pack.id,
		idempotencyKey: `stripe-credit-top-up:${stripeEnvironment}:${session.id}`,
		expiresAt: expiresAt.toISOString(),
		metadata: {
			checkoutSessionId: session.id,
			paymentIntentId: paymentIntent ?? null,
			amountPaid: session.amount_total ?? pack.priceMicros / 10_000,
			currency: session.currency ?? pack.currency,
		},
		now: now.toISOString(),
	});
	const customerId =
		typeof session.customer === "string"
			? session.customer
			: session.customer?.id;
	if (customerId) {
		await linkBillingAccountStripeCustomerIfUnbound(db, {
			organizationId,
			stripeCustomerId: customerId,
			stripeEnvironment,
			now: now.toISOString(),
		});
	}
}

export async function handleCreditTopUpRefund(
	db: DbClient,
	charge: Stripe.Charge,
): Promise<boolean> {
	const paymentIntentId =
		typeof charge.payment_intent === "string"
			? charge.payment_intent
			: charge.payment_intent?.id;
	if (!paymentIntentId) return false;
	return forfeitRefundedTopUp(db, {
		paymentIntentId,
		amount: charge.amount,
		amountRefunded: charge.amount_refunded,
		now: new Date().toISOString(),
	});
}
