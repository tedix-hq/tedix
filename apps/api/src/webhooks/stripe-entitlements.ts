import type { StripeEnvironment } from "@tedix/api-contract/schemas/billing";
import type { DbClient } from "@tedix/db/client";
import { getBillingEntitlementByStripeCustomerId } from "@tedix/db/queries/billing/entitlements";
import { getActiveBillingPlanForStripeCatalog } from "@tedix/db/queries/billing/plans";
import { applyStripeBillingWebhook } from "@tedix/db/queries/billing/stripe-webhooks";
import type Stripe from "stripe";
import {
	resolveStripeSubscriptionPlan,
	stripeInvoiceSubscriptionId,
} from "../lib/stripe-billing";
import {
	type StripeBillingReceipt,
	stripeSubscriptionHasActiveEntitlement,
	syncSubscriptionState,
} from "./stripe-subscription-sync";

export async function handleCheckoutCompleted(
	db: DbClient,
	receipt: StripeBillingReceipt,
	stripe: Stripe,
	session: Stripe.Checkout.Session,
	stripeEnvironment: StripeEnvironment,
) {
	const orgId = session.metadata?.organizationId;
	if (!orgId) {
		console.error("Checkout session missing organizationId metadata");
		return;
	}

	const customerId =
		typeof session.customer === "string"
			? session.customer
			: session.customer?.id;
	if (!customerId) {
		throw new Error(`Checkout session ${session.id} has no customer`);
	}

	const subscriptionId =
		typeof session.subscription === "string"
			? session.subscription
			: session.subscription?.id;
	if (!subscriptionId) {
		throw new Error(`Checkout session ${session.id} has no subscription`);
	}
	const subscription = await stripe.subscriptions.retrieve(subscriptionId);
	const resolved = await resolveStripeSubscriptionPlan(
		subscription,
		(planKey, stripeCatalogVersion) =>
			getActiveBillingPlanForStripeCatalog(
				db,
				planKey,
				stripeCatalogVersion,
				new Date().toISOString(),
			),
	);
	if (!resolved) {
		throw new Error(`Checkout session ${session.id} has no Tedix plan price`);
	}
	const outcome = await syncSubscriptionState(
		db,
		receipt,
		subscription,
		resolved.plan,
		resolved.item,
		stripeEnvironment,
		orgId,
		true,
	);
	if (!outcome) {
		throw new Error(
			`Checkout session ${session.id} could not bind its intended billing account`,
		);
	}
	return outcome;
}

export async function handleSubscriptionUpdated(
	db: DbClient,
	receipt: StripeBillingReceipt,
	stripe: Stripe,
	eventSubscription: Stripe.Subscription,
	stripeEnvironment: StripeEnvironment,
) {
	const subscription = await stripe.subscriptions.retrieve(
		eventSubscription.id,
	);
	const metadataOrgId = subscription.metadata.organizationId;
	const resolved = await resolveStripeSubscriptionPlan(
		subscription,
		(planKey, stripeCatalogVersion) =>
			getActiveBillingPlanForStripeCatalog(
				db,
				planKey,
				stripeCatalogVersion,
				new Date().toISOString(),
			),
	);
	if (!resolved) {
		if (metadataOrgId) {
			throw new Error(
				`Tedix subscription ${subscription.id} has no Tedix plan price`,
			);
		}
		return;
	}
	return syncSubscriptionState(
		db,
		receipt,
		subscription,
		resolved.plan,
		resolved.item,
		stripeEnvironment,
		metadataOrgId,
	);
}

export async function handleSubscriptionDeleted(
	db: DbClient,
	receipt: StripeBillingReceipt,
	subscription: Stripe.Subscription,
	stripeEnvironment: StripeEnvironment,
) {
	const customerId =
		typeof subscription.customer === "string"
			? subscription.customer
			: subscription.customer?.id;
	if (!customerId) return;

	const entitlement = await getBillingEntitlementByStripeCustomerId(
		db,
		customerId,
		stripeEnvironment,
	);
	if (!entitlement) return;
	if (
		entitlement.account.stripeSubscriptionId &&
		entitlement.account.stripeSubscriptionId !== subscription.id
	) {
		return;
	}

	return applyStripeBillingWebhook(db, receipt, {
		account: entitlement.account,
		currentPlan: entitlement.plan,
		applyPlanFeatures: true,
		planKey: "starter",
		status: "cancelled",
		stripeEnvironment,
		stripeCustomerId: customerId,
		stripeSubscriptionId: subscription.id,
		stripeCancelAtPeriodEnd: false,
		periodStart: entitlement.account.periodStart,
		periodEnd: entitlement.account.periodEnd,
		now: new Date().toISOString(),
		metadata: { stripeStatus: subscription.status, stripeEnvironment },
	});
}

export async function handlePaymentFailed(
	db: DbClient,
	receipt: StripeBillingReceipt,
	stripe: Stripe,
	eventInvoice: Stripe.Invoice,
	stripeEnvironment: StripeEnvironment,
) {
	const invoice = await stripe.invoices.retrieve(eventInvoice.id);
	if (invoice.status === "paid") return;
	const customerId =
		typeof invoice.customer === "string"
			? invoice.customer
			: invoice.customer?.id;
	if (!customerId) return;

	const entitlement = await getBillingEntitlementByStripeCustomerId(
		db,
		customerId,
		stripeEnvironment,
	);
	if (!entitlement) return;

	// Only suspend if this isn't the first attempt (Stripe retries)
	if ((invoice.attempt_count ?? 0) >= 2) {
		const subscriptionId =
			stripeInvoiceSubscriptionId(invoice) ??
			entitlement.account.stripeSubscriptionId;
		if (subscriptionId) {
			const subscription = await stripe.subscriptions.retrieve(subscriptionId);
			if (stripeSubscriptionHasActiveEntitlement(subscription.status)) return;
		}
		return applyStripeBillingWebhook(db, receipt, {
			account: entitlement.account,
			currentPlan: entitlement.plan,
			applyPlanFeatures: false,
			planKey: entitlement.plan.planKey,
			status: "past_due",
			stripeEnvironment,
			stripeCustomerId: customerId,
			stripeSubscriptionId: subscriptionId,
			periodStart: entitlement.account.periodStart,
			periodEnd: entitlement.account.periodEnd,
			now: new Date().toISOString(),
			metadata: {
				stripeCancelAt: entitlement.account.metadata.stripeCancelAt ?? null,
				stripeInvoiceId: invoice.id,
				paymentFailed: true,
				stripeEnvironment,
			},
		});
	}
}

export async function handleInvoicePaid(
	db: DbClient,
	receipt: StripeBillingReceipt,
	stripe: Stripe,
	invoice: Stripe.Invoice,
	stripeEnvironment: StripeEnvironment,
) {
	const customerId =
		typeof invoice.customer === "string"
			? invoice.customer
			: invoice.customer?.id;
	if (!customerId) return;
	const currentEntitlement = await getBillingEntitlementByStripeCustomerId(
		db,
		customerId,
		stripeEnvironment,
	);
	const subscriptionId = stripeInvoiceSubscriptionId(invoice);
	// Never treat a top-up/one-off invoice as the current subscription invoice.
	if (
		currentEntitlement?.account.stripeSubscriptionId &&
		subscriptionId !== currentEntitlement.account.stripeSubscriptionId
	)
		return;
	if (!subscriptionId) return;
	const subscription = await stripe.subscriptions.retrieve(subscriptionId);
	// A final zero-dollar or prorated invoice can be paid after
	// customer.subscription.deleted. The invoice stream is deliberately separate
	// from the subscription stream, so guard the canonical subscription status
	// before re-projecting its former paid plan over the cancellation downgrade.
	if (!stripeSubscriptionHasActiveEntitlement(subscription.status)) return;
	const resolved = await resolveStripeSubscriptionPlan(
		subscription,
		(planKey, stripeCatalogVersion) =>
			getActiveBillingPlanForStripeCatalog(
				db,
				planKey,
				stripeCatalogVersion,
				new Date().toISOString(),
			),
	);
	if (!resolved) {
		throw new Error(`Paid Tedix invoice ${invoice.id} has no Tedix plan price`);
	}
	// Included credits come with the active period itself; a paid invoice
	// only keeps the subscription state current.
	return syncSubscriptionState(
		db,
		receipt,
		subscription,
		resolved.plan,
		resolved.item,
		stripeEnvironment,
		subscription.metadata.organizationId,
	);
}
