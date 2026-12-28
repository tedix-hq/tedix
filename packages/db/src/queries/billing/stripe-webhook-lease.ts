import { stripeWebhookEvents } from "../../schema-pg/tables/billing";
import { and, eq, gt, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { type StripeWebhookEvent } from "../../schema/billing";

export type StripeWebhookLease = Pick<
	StripeWebhookEvent,
	"eventId" | "attemptCount"
>;

function ownsStripeWebhookLease(lease: StripeWebhookLease) {
	return and(
		eq(stripeWebhookEvents.eventId, lease.eventId),
		eq(stripeWebhookEvents.status, "processing"),
		eq(stripeWebhookEvents.attemptCount, lease.attemptCount),
		gt(sql`${stripeWebhookEvents.leaseExpiresAt}::timestamptz`, sql`now()`),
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
		.where(and(ownsStripeWebhookLease(input), guard));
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
		.where(ownsStripeWebhookLease(input));
}
