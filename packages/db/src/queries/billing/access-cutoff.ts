/**
 * When a subscription set to cancel stops paying for work.
 *
 * Stripe's deletion event can arrive after the billing roll, so the cutoff is
 * enforced from the account itself. The webhook records it as
 * `metadata.stripeCancelAt`. It is not always the period end: a yearly
 * subscription keeps monthly credit windows, which renew until the year ends.
 * An account flagged before the cutoff was recorded ends with its current
 * period.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type SQL, sql, type SQLWrapper } from "drizzle-orm";
import type { BillingAccount } from "../../schema/billing";

type CancellationColumns = Record<
	"metadata" | "stripeCancelAtPeriodEnd" | "periodEnd",
	SQLWrapper
>;

/** The instant paid access ends, or null when no cancellation is scheduled. */
export function billingAccessEndsAtSql(
	account: CancellationColumns,
): SQL<string | null> {
	return sql<
		string | null
	>`COALESCE(${account.metadata} ->> 'stripeCancelAt', CASE WHEN ${account.stripeCancelAtPeriodEnd} THEN ${account.periodEnd} END)`;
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
	return account.stripeCancelAtPeriodEnd ? account.periodEnd : null;
}
