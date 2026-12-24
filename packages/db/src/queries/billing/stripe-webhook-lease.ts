import { stripeWebhookEvents } from "../../schema-pg/core";
import { and, eq, gt, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";
import { type StripeWebhookEvent } from "../../schema/billing";

export type StripeWebhookLease = Pick<
	StripeWebhookEvent,
	"eventId" | "attemptCount"
>;

function ownsStripeWebhookLease(db: DbClient, lease: StripeWebhookLease) {
	return and(
		eq(stripeWebhookEvents.eventId, lease.eventId),
		eq(stripeWebhookEvents.status, "processing"),
		eq(stripeWebhookEvents.attemptCount, lease.attemptCount),
		coreStore(db) === "postgres"
			? gt(sql`${stripeWebhookEvents.leaseExpiresAt}::timestamptz`, sql`now()`)
			: gt(
					stripeWebhookEvents.leaseExpiresAt,
					sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
				),
	);
}

export function buildMarkStripeWebhookEventProcessedStatement(
	db: DbClient,
	input: StripeWebhookLease & {
		outcome: string | SQL;
		now: string;
	},
	guard?: SQL,
) {
	return db
		.update(stripeWebhookEvents)
		.set({
			status: "processed",
			outcome: input.outcome,
			leaseExpiresAt: null,
			lastError: null,
			processedAt: input.now,
			updatedAt: input.now,
		})
		.where(and(ownsStripeWebhookLease(db, input), guard));
}

export async function markStripeWebhookEventProcessed(
	db: DbClient,
	input: StripeWebhookLease & { outcome: string; now: string },
): Promise<boolean> {
	const [processed] = await buildMarkStripeWebhookEventProcessedStatement(
		db,
		input,
	).returning({ eventId: stripeWebhookEvents.eventId });
	return Boolean(processed);
}

export async function markStripeWebhookEventFailed(
	db: DbClient,
	input: StripeWebhookLease & {
		error: string;
		now: string;
	},
): Promise<void> {
	await db
		.update(stripeWebhookEvents)
		.set({
			status: "failed",
			leaseExpiresAt: null,
			lastError: input.error.slice(0, 2_000),
			updatedAt: input.now,
		})
		.where(ownsStripeWebhookLease(db, input));
}
