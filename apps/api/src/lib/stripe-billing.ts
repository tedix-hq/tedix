import {
	BILLING_PLAN_KEYS,
	type BillingPlanKey,
	type BillingPlanVersion,
} from "@tedix/db/schema/billing";
import type Stripe from "stripe";
import { sha256Hex } from "@tedix/worker-kit/crypto";

/**
 * Stripe prices are resolved by lookup key, never by a stored price id, so an
 * installation only needs a Stripe account whose active prices carry these
 * keys (`scripts/billing/reconcile-stripe.ts` creates them).
 */

/** The metered pay-as-you-go credit price (EUR 0.01 per credit). */
export const STRIPE_CREDIT_PAYG_LOOKUP_KEY = "tedix_credits_payg_eur_v1";

/** Subscription metadata: the monthly AI limit the owner chose at checkout. */
export const STRIPE_PAYG_CAP_METADATA_KEY = "payAsYouGoMonthlyCapMicros";

/**
 * The catalog version is operator data carried on the plan row as
 * `metadata.stripeCatalogVersion`: the ops billing-catalog apply writes it
 * beside the prices it sells, and public seeds mark only their example rows.
 * A plan without it cannot name a lookup key.
 */
export function stripePlanPriceLookupKey(
	plan: Pick<BillingPlanVersion, "planKey" | "metadata">,
	interval: "month" | "year",
	unit?: "builder_seat" | "active_agent",
): string {
	const catalogVersion = plan.metadata?.stripeCatalogVersion;
	if (
		typeof catalogVersion !== "number" ||
		!Number.isInteger(catalogVersion) ||
		catalogVersion < 1
	) {
		throw new Error(
			`Billing plan ${plan.planKey} has no Stripe catalog version`,
		);
	}
	const unitPrefix = unit ? `${unit}_` : "";
	return `tedix_${plan.planKey}_${unitPrefix}${interval}_v${catalogVersion}`;
}

const PLAN_PRICE_LOOKUP_KEY = new RegExp(
	`^tedix_(${BILLING_PLAN_KEYS.join("|")})_(?:month|year)_v(\\d+)$`,
);

/**
 * The plan and catalog version a licensed Stripe plan price sells, read from
 * its lookup key. Builder seat, active-agent and per-organization prices carry
 * other lookup keys and never name a plan.
 */
export function planFromStripePriceLookupKey(
	lookupKey: string | null | undefined,
): { planKey: BillingPlanKey; stripeCatalogVersion: number } | null {
	const match = lookupKey ? PLAN_PRICE_LOOKUP_KEY.exec(lookupKey) : null;
	if (!match?.[1] || !match[2]) return null;
	return {
		planKey: match[1] as BillingPlanKey,
		stripeCatalogVersion: Number(match[2]),
	};
}

/**
 * A plan that lets admins opt into pay-as-you-go carries the metered credit
 * price on its subscription, so pay-as-you-go credits can be billed once an
 * admin turns it on. Nothing is billed while it is off.
 */
export function planSellsPayAsYouGo(
	plan: Pick<BillingPlanVersion, "allowOverage">,
): boolean {
	return plan.allowOverage;
}

export interface ResolvedStripePlan {
	plan: BillingPlanVersion;
	item: Stripe.SubscriptionItem;
}

/**
 * Resolve the licensed plan item without depending on Stripe's item order.
 * Metered overage and licensed plan items can arrive in either order; only
 * the licensed plan price carries a plan lookup key.
 */
export async function resolveStripeSubscriptionPlan(
	subscription: Stripe.Subscription,
	findPlan: (
		planKey: BillingPlanKey,
		stripeCatalogVersion: number,
	) => Promise<BillingPlanVersion | null>,
): Promise<ResolvedStripePlan | null> {
	for (const item of subscription.items.data) {
		const price = planFromStripePriceLookupKey(item.price.lookup_key);
		if (!price) continue;
		const plan = await findPlan(price.planKey, price.stripeCatalogVersion);
		if (plan) return { plan, item };
	}
	return null;
}

export function stripeSubscriptionPeriod(
	item: Stripe.SubscriptionItem | undefined,
	now = new Date(),
): { start: string; end: string } {
	const startSeconds = item?.current_period_start;
	const endSeconds = item?.current_period_end;
	return {
		start: startSeconds
			? new Date(startSeconds * 1_000).toISOString()
			: now.toISOString(),
		end: endSeconds
			? new Date(endSeconds * 1_000).toISOString()
			: new Date(
					Date.UTC(
						now.getUTCFullYear(),
						now.getUTCMonth() + 1,
						now.getUTCDate(),
					),
				).toISOString(),
	};
}

export function stripeInvoiceSubscriptionId(
	invoice: Stripe.Invoice,
): string | null {
	const parent = invoice.parent as {
		subscription_details?: {
			subscription?: string | Stripe.Subscription | null;
		} | null;
	} | null;
	const subscription = parent?.subscription_details?.subscription;
	if (!subscription) return null;
	return typeof subscription === "string" ? subscription : subscription.id;
}

export async function stripeCheckoutIdempotencyKey(input: {
	organizationId: string;
	planVersionId: string;
	lineItems: ReadonlyArray<{ price: string; quantity?: number }>;
	customerId: string | undefined;
	customerEmail?: string;
	interval: "month" | "year";
	payAsYouGoMonthlyCapMicros: number | null;
	successUrl: string;
	cancelUrl: string;
	nowMs?: number;
}): Promise<string> {
	const bucket = Math.floor((input.nowMs ?? Date.now()) / (30 * 60 * 1_000));
	const payload = [
		input.organizationId,
		input.planVersionId,
		JSON.stringify(input.lineItems),
		input.customerId ?? "",
		input.interval,
		String(input.payAsYouGoMonthlyCapMicros ?? ""),
		input.successUrl,
		input.cancelUrl,
		String(bucket),
		// Keep the previous key when the request still has no email parameter.
		...(input.customerEmail ? [JSON.stringify(input.customerEmail)] : []),
	].join("\n");
	const suffix = await sha256Hex(payload);
	// Raise the version when the session's fixed options change: Stripe refuses a
	// reused key whose session details differ.
	return `tedix:checkout:v2:${suffix}`;
}
