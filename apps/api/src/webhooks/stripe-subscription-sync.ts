import type { StripeEnvironment } from "@tedix/api-contract/schemas/billing";
import { PayAsYouGoMonthlyCapMicrosSchema } from "@tedix/api-contract/schemas/billing-credits";
import type { DbClient } from "@tedix/db/client";
import {
	getBillingEntitlement,
	getBillingEntitlementByStripeCustomerId,
} from "@tedix/db/queries/billing/entitlements";
import { applyStripeBillingWebhook } from "@tedix/db/queries/billing/stripe-webhooks";
import type {
	BillingAccount,
	BillingPlanVersion,
} from "@tedix/db/schema/billing";
import type Stripe from "stripe";
import {
	STRIPE_PAYG_CAP_METADATA_KEY,
	stripeSubscriptionPeriod,
} from "../lib/stripe-billing";

export type StripeBillingReceipt = Parameters<
	typeof applyStripeBillingWebhook
>[1];

function billingSubscriptionStatus(
	status: Stripe.Subscription.Status,
): "trial" | "active" | "past_due" | "cancelled" | "suspended" {
	if (status === "trialing") return "trial";
	if (status === "active") return "active";
	if (status === "past_due") return "past_due";
	if (status === "canceled" || status === "incomplete_expired") {
		return "cancelled";
	}
	return "suspended";
}

export function stripeSubscriptionHasActiveEntitlement(
	status: Stripe.Subscription.Status,
): boolean {
	return status === "active" || status === "trialing";
}

/**
 * The monthly AI limit the owner chose at checkout, only for the event that
 * starts the subscription. Later events carry the same metadata, and by then
 * the owner may have changed or turned off pay-as-you-go.
 */
function payAsYouGoCapToStart(
	account: Pick<BillingAccount, "stripeSubscriptionId" | "metadata">,
	subscription: Stripe.Subscription,
): number | null {
	const starts =
		stripeSubscriptionHasActiveEntitlement(subscription.status) &&
		(account.stripeSubscriptionId !== subscription.id ||
			// Linked before its first payment went through.
			account.metadata.stripeStatus === "incomplete");
	const chosen = PayAsYouGoMonthlyCapMicrosSchema.safeParse(
		Number(subscription.metadata[STRIPE_PAYG_CAP_METADATA_KEY]),
	);
	return starts && chosen.success ? chosen.data : null;
}

export async function syncSubscriptionState(
	db: DbClient,
	receipt: StripeBillingReceipt,
	subscription: Stripe.Subscription,
	plan: BillingPlanVersion,
	planItem: Stripe.SubscriptionItem | undefined,
	stripeEnvironment: StripeEnvironment,
	metadataOrganizationId: string | undefined,
	requireMetadataOrganization = false,
) {
	const customerId =
		typeof subscription.customer === "string"
			? subscription.customer
			: subscription.customer?.id;
	if (!customerId) return null;
	let entitlement = await getBillingEntitlementByStripeCustomerId(
		db,
		customerId,
		stripeEnvironment,
	);
	if (!entitlement && metadataOrganizationId) {
		entitlement = await getBillingEntitlement(db, metadataOrganizationId);
		if (
			entitlement?.account.stripeCustomerId &&
			entitlement.account.stripeCustomerId !== customerId
		) {
			throw new Error(
				`Billing account ${metadataOrganizationId} is already bound to a different Stripe customer`,
			);
		}
	}
	if (!entitlement) return null;
	if (
		entitlement.account.stripeSubscriptionId &&
		entitlement.account.stripeSubscriptionId !== subscription.id &&
		["active", "trial", "past_due"].includes(entitlement.account.status)
	) {
		return null;
	}
	if (
		requireMetadataOrganization &&
		entitlement.account.organizationId !== metadataOrganizationId
	)
		return null;
	const period = stripeSubscriptionPeriod(planItem);
	// Read before the yearly case below shortens the period to one month.
	const cancelAt = subscription.cancel_at
		? new Date(subscription.cancel_at * 1_000).toISOString()
		: subscription.cancel_at_period_end
			? period.end
			: null;
	// An annual provider subscription still has monthly included-credit windows.
	if (
		entitlement.plan.metadata.monetaryInference &&
		planItem?.price.recurring?.interval === "year"
	) {
		if (
			entitlement.account.periodStart >= period.start &&
			entitlement.account.periodEnd <= period.end
		) {
			period.start = entitlement.account.periodStart;
			period.end = entitlement.account.periodEnd;
		} else {
			const monthlyEnd = new Date(period.start);
			monthlyEnd.setUTCMonth(monthlyEnd.getUTCMonth() + 1);
			period.end = monthlyEnd.toISOString();
		}
	}

	return applyStripeBillingWebhook(db, receipt, {
		account: entitlement.account,
		currentPlan: entitlement.plan,
		startPayAsYouGoCapMicros: payAsYouGoCapToStart(
			entitlement.account,
			subscription,
		),
		applyPlanFeatures: true,
		planKey: plan.planKey,
		planVersion: plan,
		status: billingSubscriptionStatus(subscription.status),
		stripeEnvironment,
		stripeCustomerId: customerId,
		stripeSubscriptionId: subscription.id,
		stripeCancelAtPeriodEnd: subscription.cancel_at_period_end,
		periodStart: period.start,
		periodEnd: period.end,
		now: new Date().toISOString(),
		metadata: {
			stripeStatus: subscription.status,
			stripeCancelAt: cancelAt,
			stripeEnvironment,
		},
	});
}
