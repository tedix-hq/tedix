/**
 * When a subscription set to cancel, or a plan assigned until a date, stops
 * paying for work.
 *
 * Stripe's deletion event can arrive after the billing roll, so the cutoff is
 * enforced from the account itself. The webhook records it as
 * `metadata.stripeCancelAt`. It is not always the period end: a yearly
 * subscription keeps monthly credit windows, which renew until the year ends.
 * An account flagged before the cutoff was recorded ends with its current
 * period.
 *
 * An internal plan assigned with an end date records it as
 * `metadata.internalPlanAssignment.endsAt`; `endDueInternalPlans` then puts the
 * previous plan back. A Stripe subscription replaces the metadata, and with it
 * this end.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type SQL, sql, type SQLWrapper } from "drizzle-orm";
import type { BillingAccount } from "../../schema/billing";

type CancellationColumns = Record<
	"metadata" | "stripeCancelAtPeriodEnd" | "periodEnd",
	SQLWrapper
>;

/** The end date of an internal plan assigned until a date, else null. */
export function internalPlanEndsAtSql(
	metadata: SQLWrapper,
): SQL<string | null> {
	return sql<string | null>`${metadata} #>> '{internalPlanAssignment,endsAt}'`;
}

/** The instant paid access ends, or null when no end is scheduled. */
export function billingAccessEndsAtSql(
	account: CancellationColumns,
): SQL<string | null> {
	return sql<
		string | null
	>`COALESCE(${account.metadata} ->> 'stripeCancelAt', ${internalPlanEndsAtSql(account.metadata)}, CASE WHEN ${account.stripeCancelAtPeriodEnd} THEN ${account.periodEnd} END)`;
}

/**
 * The monthly credits an account's plan gives now. A cancelled subscription
 * gives none: its account falls back to the Starter plan version, whose
 * credits are the one-time trial, and a trial is never given twice.
 */
export function includedCreditsSql(
	account: Record<"status" | "includedCreditsOverride", SQLWrapper>,
	plan: Record<"includedMonthlyCredits", SQLWrapper>,
): SQL<number> {
	return sql<number>`CASE WHEN ${account.status} = 'cancelled' THEN 0
		ELSE COALESCE(${account.includedCreditsOverride}, ${plan.includedMonthlyCredits}) END`;
}

/** The end date of an account's internal plan, for an account already read. */
export function internalPlanEndsAt(
	account: Pick<BillingAccount, "metadata">,
): string | null {
	const assignment = account.metadata.internalPlanAssignment;
	return assignment &&
		typeof assignment === "object" &&
		!Array.isArray(assignment) &&
		typeof assignment.endsAt === "string"
		? assignment.endsAt
		: null;
}

/** The same instant for an account already read. */
export function billingAccessEndsAt(
	account: Pick<
		BillingAccount,
		"metadata" | "stripeCancelAtPeriodEnd" | "periodEnd"
	>,
): string | null {
	const recorded: JsonValue | undefined = account.metadata.stripeCancelAt;
	if (typeof recorded === "string") return recorded;
	const planEndsAt = internalPlanEndsAt(account);
	if (planEndsAt) return planEndsAt;
	return account.stripeCancelAtPeriodEnd ? account.periodEnd : null;
}
