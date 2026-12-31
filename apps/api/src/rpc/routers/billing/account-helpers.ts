/** Stripe customer lookup and credit cap readers behind the billing account routes. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	type CreditAllowance,
	type CreditRefusalCode,
} from "@tedix/api-contract/schemas/billing-credits";
import {
	type CreditPoolSnapshot,
	getCreditPoolSnapshot,
	unspentCredits,
} from "@tedix/db/queries/billing/credit-pool";
import { getCreditSubjectUsedCredits } from "@tedix/db/queries/billing/credit-limits";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import { getStripe } from "../../../lib/stripe";
import {
	getStripeEnvironmentConfig,
	resolveStripeEnvironment,
} from "../../../lib/stripe-environment";
import { type BaseContext } from "../../orpc";
import { billingOrganization, readPendingCredits } from "./shared";
import { NOMINAL_TURN_CREDITS } from "@tedix/api-contract/schemas/billing-credits";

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
	subject: CreditSubject,
): Promise<CreditAllowance> {
	return allowanceFrom(
		context,
		await readSubjectPool(context, organizationId, subject),
		subject,
	);
}

/**
 * A member's own cap and the organization's chat credit warning, without
 * exposing the pool's figures.
 */
export async function readMyCredits(
	context: BaseContext,
	organizationId: string,
	userId: string,
): Promise<CreditAllowance> {
	const subject = { kind: "member" as const, key: userId };
	const snapshot = await readSubjectPool(context, organizationId, subject);
	const [allowance, creditStatus] = await Promise.all([
		allowanceFrom(context, snapshot, subject),
		replyCreditStatus(context, organizationId, snapshot),
	]);
	return {
		...allowance,
		organizationTooLow: creditStatus !== "ok",
		organizationCreditsExhausted: creditStatus === "exhausted",
	};
}

async function replyCreditStatus(
	context: BaseContext,
	organizationId: string,
	snapshot: CreditPoolSnapshot,
): Promise<"ok" | "low" | "exhausted"> {
	// Without a running plan, more credits would not help.
	if (snapshot.status === "cancelled" || snapshot.status === "suspended")
		return "ok";
	const [pending, policy] = await Promise.all([
		readPendingCredits(context, organizationId, snapshot),
		getOrganizationRunnerPolicy(context.db, organizationId).catch(
			() => undefined,
		),
	]);
	// Replies on the organization's own key or computers need no Tedix credits.
	if (
		tedixCreditsOff(policy) ||
		Object.values(policy?.providers ?? {}).some(
			(provider) =>
				provider.enabled &&
				(provider.kind === "api_key" || provider.kind === "gateway"),
		)
	)
		return "ok";
	// Holds can come back when work finishes. Only spent credits can exhaust the pool.
	const left =
		unspentCredits(snapshot) - pending.aiCredits - pending.toolRunCredits;
	if (left <= 0) return "exhausted";
	// The next prompt and model are unknown. Warn if a typical turn or a
	// repeat of the last reply might not fit; the actual request decides.
	return left < Math.max(NOMINAL_TURN_CREDITS, pending.replyCredits ?? 0)
		? "low"
		: "ok";
}

type CreditSubject = { kind: "tedi" | "member"; key: string };

async function readSubjectPool(
	context: BaseContext,
	organizationId: string,
	subject: CreditSubject,
): Promise<CreditPoolSnapshot> {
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
	return snapshot;
}

async function allowanceFrom(
	context: BaseContext,
	snapshot: CreditPoolSnapshot,
	subject: CreditSubject,
): Promise<CreditAllowance> {
	const { organizationId } = snapshot;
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
