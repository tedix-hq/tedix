/** Pay-as-you-go credit meter outbox queries. */

import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { billingCreditMeterOutbox as schemaBillingCreditMeterOutbox } from "../../schema/billing-credits";

/** One queued export of pay-as-you-go credits to the Stripe meter. */
export type CreditMeterOutboxRow =
	typeof schemaBillingCreditMeterOutbox.$inferSelect;

export async function claimStripeMeterOutbox(
	db: DbClient,
	input: {
		stripeEnvironment?: "test" | "live";
		now: string;
		leaseExpiresAt: string;
		limit: number;
	},
): Promise<CreditMeterOutboxRow[]> {
	const billingCreditMeterOutbox = coreTable(
		db,
		schemaBillingCreditMeterOutbox,
	);
	const candidates = await db
		.select({ id: billingCreditMeterOutbox.id })
		.from(billingCreditMeterOutbox)
		.where(
			and(
				eq(
					billingCreditMeterOutbox.stripeEnvironment,
					input.stripeEnvironment ?? "live",
				),
				inArray(billingCreditMeterOutbox.status, [
					"pending",
					"failed",
					"sending",
				]),
				lte(billingCreditMeterOutbox.nextAttemptAt, input.now),
				or(
					eq(billingCreditMeterOutbox.status, "pending"),
					eq(billingCreditMeterOutbox.status, "failed"),
					lte(billingCreditMeterOutbox.leaseExpiresAt, input.now),
				),
			),
		)
		.orderBy(asc(billingCreditMeterOutbox.createdAt))
		.limit(input.limit);
	if (candidates.length === 0) return [];
	// The ids bind as one set, so one UPDATE claims the whole drain batch.
	// Each row's claim stays row-atomic through the guard predicates.
	return db
		.update(billingCreditMeterOutbox)
		.set({
			status: "sending",
			leaseExpiresAt: input.leaseExpiresAt,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(
					billingCreditMeterOutbox.stripeEnvironment,
					input.stripeEnvironment ?? "live",
				),
				anyIds(
					db,
					billingCreditMeterOutbox.id,
					candidates.map((row) => row.id),
				),
				inArray(billingCreditMeterOutbox.status, [
					"pending",
					"failed",
					"sending",
				]),
				or(
					eq(billingCreditMeterOutbox.status, "pending"),
					eq(billingCreditMeterOutbox.status, "failed"),
					lte(billingCreditMeterOutbox.leaseExpiresAt, input.now),
				),
			),
		)
		.returning();
}

export async function markStripeMeterOutboxSent(
	db: DbClient,
	input: {
		id: string;
		stripeEventId: string;
		now: string;
	},
): Promise<void> {
	const billingCreditMeterOutbox = coreTable(
		db,
		schemaBillingCreditMeterOutbox,
	);
	await db
		.update(billingCreditMeterOutbox)
		.set({
			status: "sent",
			stripeEventId: input.stripeEventId,
			sentAt: input.now,
			leaseExpiresAt: null,
			lastError: null,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditMeterOutbox.id, input.id),
				eq(billingCreditMeterOutbox.status, "sending"),
			),
		);
}

/**
 * Retry ceiling for one outbox row. With exponential backoff capped at 24h
 * this spans roughly ten days of retries before the row dead-letters — long
 * past any transient Stripe outage, short enough that a poisoned row (deleted
 * customer, retired meter) stops consuming batch slots forever.
 */
export const STRIPE_METER_OUTBOX_MAX_ATTEMPTS = 20;

export async function markStripeMeterOutboxFailed(
	db: DbClient,
	input: {
		id: string;
		error: string;
		nextAttemptAt: string;
		now: string;
		maxAttempts?: number;
	},
): Promise<void> {
	const maxAttempts = input.maxAttempts ?? STRIPE_METER_OUTBOX_MAX_ATTEMPTS;
	const billingCreditMeterOutbox = coreTable(
		db,
		schemaBillingCreditMeterOutbox,
	);
	await db
		.update(billingCreditMeterOutbox)
		.set({
			status: sql`CASE WHEN ${billingCreditMeterOutbox.attemptCount} + 1 >= ${maxAttempts} THEN 'dead' ELSE 'failed' END`,
			attemptCount: sql`${billingCreditMeterOutbox.attemptCount} + 1`,
			nextAttemptAt: input.nextAttemptAt,
			leaseExpiresAt: null,
			lastError: input.error.slice(0, 2_000),
			updatedAt: input.now,
		})
		.where(
			and(
				eq(billingCreditMeterOutbox.id, input.id),
				eq(billingCreditMeterOutbox.status, "sending"),
			),
		);
}
