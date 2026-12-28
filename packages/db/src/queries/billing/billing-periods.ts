/** Billing period rollover and operator period corrections. */

import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbClient } from "../../client";
import {
	billingAccounts,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";
import { batchNonEmpty } from "../../utils/batch";
import { type BillingAccount } from "../../schema/billing";
import { billingAccessEndsAtSql } from "./access-cutoff";
import { BillingConflictError } from "./credit-top-ups";

/** A billing period correction refused for its input; safe to show the caller. */
export class BillingPeriodRejectedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BillingPeriodRejectedError";
	}
}

/**
 * Put a billing account back on a correct period window.
 *
 * `rollBillingPeriods` is already monthly — it advances `periodEnd` by one
 * `setUTCMonth` whenever a window has closed. What it cannot do is reach an
 * account whose window is WRONG rather than expired: an account provisioned
 * with a year-long window has one monthly allowance covering a year, and the
 * roll would not touch it until that window closes. Nothing in the product
 * could correct that, which is why an operator's only options were a credit
 * grant or waiting out the window.
 *
 * Deliberately narrow: it moves the window and nothing else. It does not
 * change the plan, the status, the mode, or any balance. Concurrency is fenced
 * on `entitlementVersion` like every other entitlement write, and the version
 * bump makes downstream caches re-read.
 *
 * IT RESETS ALLOWANCE ACCOUNTING, DELIBERATELY. Reservations are matched on the
 * PAIR (`period_start`, `period_end`), so moving either end detaches the usage
 * already metered against the old window and the included allowance reads as
 * untouched again. That is the intended effect — the reason to correct a window
 * is usually that an allowance was stretched across the wrong span, and
 * re-homing the usage would leave the account over allowance and still blocked.
 * It is recorded rather than implied: the orphaned totals go into
 * `lastPeriodCorrection` so the reset is reconstructable afterwards.
 *
 * `periodStart` may still not move EARLIER than the current one. Re-opening a
 * span that has already closed would pull in usage from periods before it.
 */
export async function correctBillingAccountPeriod(
	db: DbClient,
	input: {
		organizationId: string;
		periodStart: string;
		periodEnd: string;
		now: string;
		/** Why, for the audit trail. Required: a silent period rewrite is a bug. */
		reason: string;
	},
): Promise<BillingAccount | null> {
	if (!input.reason.trim())
		throw new BillingPeriodRejectedError(
			"A billing period correction must record a reason",
		);
	if (Date.parse(input.periodEnd) <= Date.parse(input.periodStart))
		throw new BillingPeriodRejectedError(
			"Billing period must end after it starts",
		);

	const [account] = await db
		.select()
		.from(billingAccounts)
		.where(eq(billingAccounts.organizationId, input.organizationId))
		.limit(1);
	if (!account) return null;
	if (Date.parse(input.periodStart) < Date.parse(account.periodStart))
		throw new BillingPeriodRejectedError(
			"A correction may not move periodStart earlier: usage already metered against this window would lose its period",
		);
	// What the reset is about to detach, captured before it is detached.
	const [orphaned] = await db
		.select({
			tokens: sql<number>`COALESCE(SUM(${billingUsageReservations.estimatedInputTokens} + ${billingUsageReservations.estimatedOutputTokens}), 0)`,
			chargeMicros: sql<number>`COALESCE(SUM(${billingUsageReservations.estimatedChargeMicros}), 0)`,
		})
		.from(billingUsageReservations)
		.where(
			and(
				eq(billingUsageReservations.organizationId, input.organizationId),
				inArray(billingUsageReservations.status, ["reserved", "settled"]),
				eq(billingUsageReservations.periodStart, account.periodStart),
				eq(billingUsageReservations.periodEnd, account.periodEnd),
			),
		);
	const [updated] = await db
		.update(billingAccounts)
		.set({
			periodStart: input.periodStart,
			periodEnd: input.periodEnd,
			entitlementVersion: account.entitlementVersion + 1,
			metadata: {
				...account.metadata,
				lastPeriodCorrection: {
					at: input.now,
					reason: input.reason,
					from: { start: account.periodStart, end: account.periodEnd },
					to: { start: input.periodStart, end: input.periodEnd },
					// The allowance usage this correction detached. Charges are
					// untouched — only the allowance window moved.
					allowanceReset: {
						orphanedTokens: Number(orphaned?.tokens ?? 0),
						orphanedChargeMicros: Number(orphaned?.chargeMicros ?? 0),
					},
				},
			},
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingAccounts.organizationId, input.organizationId),
				eq(billingAccounts.entitlementVersion, account.entitlementVersion),
			),
		)
		.returning();
	if (!updated)
		throw new BillingConflictError(
			"Billing account changed while correcting its period",
		);
	return updated;
}

function lastUtcDay(year: number, month: number): number {
	return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * The end of the monthly period after `periodStart`→`periodEnd`, clamped to
 * the target month's last day. A period clamped to a month end (31 Jan →
 * 28 Feb) keeps its anchor through the start date, so the next one ends on
 * 31 Mar rather than drifting to 28 Mar.
 */
function nextBillingPeriodEnd(periodStart: string, periodEnd: string): string {
	const end = new Date(periodEnd);
	const year = end.getUTCFullYear();
	const month = end.getUTCMonth();
	let anchorDay = end.getUTCDate();
	if (anchorDay === lastUtcDay(year, month))
		anchorDay = Math.max(anchorDay, new Date(periodStart).getUTCDate());
	const next = new Date(end);
	next.setUTCDate(1);
	next.setUTCMonth(month + 1);
	next.setUTCDate(
		Math.min(anchorDay, lastUtcDay(next.getUTCFullYear(), next.getUTCMonth())),
	);
	return next.toISOString();
}

/**
 * Suspend ended trials and open the next period of every other ended one.
 * A subscription set to cancel gets no period that would start at or after
 * its cutoff: it stays on its last one until Stripe's deletion event arrives.
 */
export async function rollBillingPeriods(
	db: DbClient,
	now: string,
): Promise<{ renewed: number; suspendedTrials: number }> {
	const accessEndsAt = billingAccessEndsAtSql(billingAccounts);
	const expired = await db
		.select()
		.from(billingAccounts)
		.where(
			and(
				inArray(billingAccounts.status, ["trial", "active"]),
				lte(billingAccounts.periodEnd, now),
				or(
					eq(billingAccounts.status, "trial"),
					isNull(accessEndsAt),
					gt(accessEndsAt, billingAccounts.periodEnd),
				),
			),
		)
		.limit(500);
	const statements: BatchItem<"sqlite">[] = [];
	const kinds: ("renewed" | "suspendedTrial")[] = [];
	for (const account of expired) {
		if (account.status === "trial") {
			statements.push(
				db
					.update(billingAccounts)
					.set({
						status: "suspended",
						entitlementVersion: account.entitlementVersion + 1,
						updatedAt: now,
					})
					.where(
						and(
							eq(billingAccounts.organizationId, account.organizationId),
							eq(
								billingAccounts.entitlementVersion,
								account.entitlementVersion,
							),
						),
					)
					.returning({ organizationId: billingAccounts.organizationId }),
			);
			kinds.push("suspendedTrial");
			continue;
		}
		const nextStart = account.periodEnd;
		// Included credits belong to their period: advancing the window starts
		// a fresh allowance. Top-up credits keep their own expiry.
		statements.push(
			db
				.update(billingAccounts)
				.set({
					periodStart: nextStart,
					periodEnd: nextBillingPeriodEnd(account.periodStart, nextStart),
					entitlementVersion: account.entitlementVersion + 1,
					updatedAt: now,
				})
				.where(
					and(
						eq(billingAccounts.organizationId, account.organizationId),
						eq(billingAccounts.entitlementVersion, account.entitlementVersion),
					),
				)
				.returning({ organizationId: billingAccounts.organizationId }),
		);
		kinds.push("renewed");
	}
	let renewed = 0;
	let suspendedTrials = 0;
	if (statements.length === 0) return { renewed, suspendedTrials };
	// A row whose entitlementVersion moved since the select is not written;
	// count only the rows each update actually returned.
	const results = (await db.batch(batchNonEmpty(statements))) as unknown[][];
	results.forEach((rows, index) => {
		if (rows.length === 0) return;
		if (kinds[index] === "renewed") renewed++;
		else suspendedTrials++;
	});
	return { renewed, suspendedTrials };
}
