/** Stripe customer lookup and credit cap readers behind the billing account routes. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	type CreditAllowance,
	type CreditRefusalCode,
} from "@tedix/api-contract/schemas/billing-credits";
import {
	type CreditPoolSnapshot,
	getCreditPoolSnapshot,
} from "@tedix/db/queries/billing/credit-pool";
import { getCreditSubjectUsedCredits } from "@tedix/db/queries/billing/credit-limits";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { getStripe } from "../../../lib/stripe";
import {
	getStripeEnvironmentConfig,
	resolveStripeEnvironment,
} from "../../../lib/stripe-environment";
import { type BaseContext } from "../../orpc";
import { billingOrganization } from "./shared";

export function unblockAction(
	reason: CreditRefusalCode | null,
	snapshot: CreditPoolSnapshot,
): "none" | "top_up" | "upgrade" | "manage_payment" {
	if (reason === "monthly_credit_limit_reached")
		return snapshot.planKey === "starter" ? "upgrade" : "top_up";
	// An ended subscription cannot be paid again; the owner chooses a plan.
	if (reason === "subscription_inactive")
		return snapshot.status === "cancelled" ? "upgrade" : "manage_payment";
	return "none";
}

export async function getStripeBillingCustomer(context: BaseContext) {
	const organizationId = billingOrganization(context);
	const environment = resolveStripeEnvironment(context.env);
	const entitlement = await getBillingEntitlement(context.db, organizationId);
	const account = entitlement?.account;
	if (!account?.stripeCustomerId || account.stripeEnvironment !== environment)
		return null;
	const stripe = await getStripe(
		getStripeEnvironmentConfig(context.env, environment).secretKey,
	);
	return {
		stripe,
		customerId: account.stripeCustomerId,
		subscriptionId: account.stripeSubscriptionId,
	};
}

/** One tedi's or member's own cap, as the admission gate counts it now. */
export async function readCreditAllowance(
	context: BaseContext,
	organizationId: string,
	subject: { kind: "tedi" | "member"; key: string },
): Promise<CreditAllowance> {
	const snapshot = await getCreditPoolSnapshot(context.db, {
		organizationId,
		now: new Date().toISOString(),
		subject:
			subject.kind === "tedi"
				? { tediId: subject.key }
				: { userId: subject.key },
	});
	if (!snapshot) {
		throw baseErrorConstructors.NOT_FOUND({
			message: "Billing account is not configured",
		});
	}
	const cap = subject.kind === "tedi" ? snapshot.tediCap : snapshot.memberCap;
	// The snapshot counts use (with held credits) only for a capped subject.
	const usedCredits =
		cap === null
			? await getCreditSubjectUsedCredits(context.db, {
					organizationId,
					periodStart: snapshot.periodStart,
					subjectKind: subject.kind,
					subjectKey: subject.key,
				})
			: subject.kind === "tedi"
				? snapshot.tediUsedCredits
				: snapshot.memberUsedCredits;
	return {
		accountStatus: snapshot.status,
		periodStart: snapshot.periodStart,
		periodEnd: snapshot.periodEnd,
		usedCredits,
		capCredits: cap,
		remainingCredits: cap === null ? null : Math.max(cap - usedCredits, 0),
	};
}
