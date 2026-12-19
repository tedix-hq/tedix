/**
 * The credit notice delivery outbox: claim due rows under a lease, then mark
 * each sent or failed.
 *
 * Settlement records each threshold once per period in
 * billing_credit_notices, and credit-notice-delivery-plan.ts queues one row
 * per recipient and channel. The sender claims due rows under a lease,
 * delivers (a Deck card through credit-notice-deck-card.ts), and marks them
 * sent; a sent row is never claimed again. Rows left over when the period
 * ends expire unsent: the month already reset.
 */

import {
	type CreditNoticeThreshold,
	CREDIT_NOTICE_THRESHOLDS,
} from "@tedix/api-contract/utils/credit-pricing";
import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { billingAccounts as schemaBillingAccounts } from "../../schema/billing";
import {
	type BillingCreditNoticeDelivery,
	billingCreditNoticeDeliveries as schemaBillingCreditNoticeDeliveries,
} from "../../schema/billing-credits";
import { organizationMembers as schemaOrganizationMembers } from "../../schema/organization-members";
import { organizations as schemaOrganizations } from "../../schema/organizations";

/** Ten tries with backoff capped at six hours span about two days. */
const CREDIT_NOTICE_DELIVERY_MAX_ATTEMPTS = 10;

export interface ClaimedCreditNoticeDelivery extends BillingCreditNoticeDelivery {
	threshold: CreditNoticeThreshold;
	organizationName: string | null;
	periodEnd: string;
	/** Member-cap notice: the capped member's display name. */
	memberLabel: string | null;
	/** Member-cap notice: the delivery goes to the capped member themself. */
	recipientIsSubject: boolean;
}

/** Rows that may be (re)sent now: pending, failed, or a lapsed lease. */
function claimable(
	billingCreditNoticeDeliveries: typeof schemaBillingCreditNoticeDeliveries,
	now: string,
) {
	return and(
		inArray(billingCreditNoticeDeliveries.status, [
			"pending",
			"failed",
			"sending",
		]),
		lte(billingCreditNoticeDeliveries.nextAttemptAt, now),
		or(
			eq(billingCreditNoticeDeliveries.status, "pending"),
			eq(billingCreditNoticeDeliveries.status, "failed"),
			lte(billingCreditNoticeDeliveries.leaseExpiresAt, now),
		),
	);
}

/**
 * Expire rows whose period ended, then lease up to `limit` due rows. Only a
 * row whose organization is still in the notice's period is claimed.
 */
export async function claimCreditNoticeDeliveries(
	db: DbQueryClient,
	input: { now: string; leaseExpiresAt: string; limit: number },
): Promise<{ claimed: ClaimedCreditNoticeDelivery[]; expired: number }> {
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	const billingAccounts = coreTable(db, schemaBillingAccounts);
	// One write batch: the expiry, then the lease of the oldest due rows.
	const [expired, leased] = await db.batch([
		db
			.update(billingCreditNoticeDeliveries)
			.set({ status: "expired", leaseExpiresAt: null, updatedAt: input.now })
			.where(
				and(
					inArray(billingCreditNoticeDeliveries.status, [
						"pending",
						"failed",
						"sending",
					]),
					or(
						eq(billingCreditNoticeDeliveries.status, "pending"),
						eq(billingCreditNoticeDeliveries.status, "failed"),
						lte(billingCreditNoticeDeliveries.leaseExpiresAt, input.now),
					),
					sql`NOT EXISTS (
					SELECT 1 FROM ${billingAccounts}
					WHERE ${billingAccounts.organizationId} = ${billingCreditNoticeDeliveries.organizationId}
						AND ${billingAccounts.periodStart} = ${billingCreditNoticeDeliveries.periodStart}
						AND ${billingAccounts.periodEnd} > ${input.now}
				)`,
				),
			)
			.returning({ id: billingCreditNoticeDeliveries.id }),
		db
			.update(billingCreditNoticeDeliveries)
			.set({
				status: "sending",
				leaseExpiresAt: input.leaseExpiresAt,
				updatedAt: input.now,
			})
			.where(
				and(
					// bound-params: a subquery, not a caller list; it binds no ids.
					inArray(
						billingCreditNoticeDeliveries.id,
						db
							.select({ id: billingCreditNoticeDeliveries.id })
							.from(billingCreditNoticeDeliveries)
							.where(claimable(billingCreditNoticeDeliveries, input.now))
							.orderBy(asc(billingCreditNoticeDeliveries.createdAt))
							.limit(input.limit),
					),
					// Rechecked on the row itself, so a parallel claim leases it once.
					claimable(billingCreditNoticeDeliveries, input.now),
				),
			)
			.returning(),
	]);
	if (leased.length === 0) return { claimed: [], expired: expired.length };

	// Display context: the organization's period, and for member-cap notices
	// who the capped member is and which recipient is the member themself.
	const organizations = coreTable(db, schemaOrganizations);
	const organizationMembers = coreTable(db, schemaOrganizationMembers);
	const memberSubjects = leased.filter((row) => row.subjectKey !== "");
	const [organizationRows, memberRows] = await db.batch([
		db
			.select({
				organizationId: billingAccounts.organizationId,
				organizationName: organizations.name,
				periodStart: billingAccounts.periodStart,
				periodEnd: billingAccounts.periodEnd,
			})
			.from(billingAccounts)
			.innerJoin(
				organizations,
				eq(organizations.id, billingAccounts.organizationId),
			)
			.where(
				anyIds(db, billingAccounts.organizationId, [
					...new Set(leased.map((row) => row.organizationId)),
				]),
			),
		// Over-reads pairs across organizations; the keyed lookup picks exact ones.
		db
			.select({
				organizationId: organizationMembers.organizationId,
				descopeUserId: organizationMembers.descopeUserId,
				userId: organizationMembers.userId,
				name: organizationMembers.name,
				email: organizationMembers.email,
			})
			.from(organizationMembers)
			.where(
				and(
					anyIds(
						db,
						organizationMembers.organizationId,
						memberSubjects.map((row) => row.organizationId),
					),
					anyIds(
						db,
						organizationMembers.descopeUserId,
						memberSubjects.map((row) => row.subjectKey),
					),
				),
			),
	]);
	const context = new Map(
		organizationRows.map((row) => [row.organizationId, row]),
	);
	const memberContext = new Map<
		string,
		{ recipientUserId: string; label: string }
	>();
	for (const row of memberRows)
		memberContext.set(`${row.organizationId}\u0000${row.descopeUserId}`, {
			recipientUserId: row.userId ?? row.descopeUserId,
			label: row.name?.trim() || row.email,
		});
	const claimed: ClaimedCreditNoticeDelivery[] = [];
	for (const row of leased) {
		const org = context.get(row.organizationId);
		if (
			!org ||
			!(CREDIT_NOTICE_THRESHOLDS as readonly number[]).includes(row.threshold)
		)
			continue;
		const member =
			row.subjectKey === ""
				? undefined
				: memberContext.get(`${row.organizationId}\u0000${row.subjectKey}`);
		claimed.push({
			...row,
			threshold: row.threshold as CreditNoticeThreshold,
			organizationName: org.organizationName,
			periodEnd: org.periodEnd,
			memberLabel: member?.label ?? null,
			recipientIsSubject:
				row.subjectKey !== "" &&
				row.recipientUserId === (member?.recipientUserId ?? row.subjectKey),
		});
	}
	return { claimed, expired: expired.length };
}

export async function markCreditNoticeDeliverySent(
	db: DbQueryClient,
	input: { id: string; deliveryRef: string | null; now: string },
): Promise<void> {
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	await db
		.update(billingCreditNoticeDeliveries)
		.set({
			status: "sent",
			deliveryRef: input.deliveryRef,
			sentAt: input.now,
			leaseExpiresAt: null,
			lastError: null,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditNoticeDeliveries.id, input.id),
				eq(billingCreditNoticeDeliveries.status, "sending"),
			),
		);
}

export async function markCreditNoticeDeliveryFailed(
	db: DbQueryClient,
	input: {
		id: string;
		error: string;
		nextAttemptAt: string;
		now: string;
		maxAttempts?: number;
	},
): Promise<void> {
	const maxAttempts = input.maxAttempts ?? CREDIT_NOTICE_DELIVERY_MAX_ATTEMPTS;
	const billingCreditNoticeDeliveries = coreTable(
		db,
		schemaBillingCreditNoticeDeliveries,
	);
	await db
		.update(billingCreditNoticeDeliveries)
		.set({
			status: sql`CASE WHEN ${billingCreditNoticeDeliveries.attemptCount} + 1 >= ${maxAttempts} THEN 'dead' ELSE 'failed' END`,
			attemptCount: sql`${billingCreditNoticeDeliveries.attemptCount} + 1`,
			nextAttemptAt: input.nextAttemptAt,
			leaseExpiresAt: null,
			lastError: input.error.slice(0, 2_000),
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditNoticeDeliveries.id, input.id),
				eq(billingCreditNoticeDeliveries.status, "sending"),
			),
		);
}
