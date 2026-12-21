import { and, eq, gt, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type StripeWebhookEvent,
	stripeWebhookEvents as schemaStripeWebhookEvents,
} from "../../schema/billing";

export type StripeWebhookLease = Pick<
	StripeWebhookEvent,
	"eventId" | "attemptCount"
>;

function ownsStripeWebhookLease(
	db: DbClient,
	stripeWebhookEvents: typeof schemaStripeWebhookEvents,
	lease: StripeWebhookLease,
) {
	return and(
		eq(stripeWebhookEvents.eventId, lease.eventId),
		eq(stripeWebhookEvents.status, "processing"),
		eq(stripeWebhookEvents.attemptCount, lease.attemptCount),
		gt(
			coreStore(db) === "postgres"
				? sql`${stripeWebhookEvents.leaseExpiresAt}::timestamptz`
				: sql`${stripeWebhookEvents.leaseExpiresAt}`,
			coreStore(db) === "postgres"
				? sql`now()`
				: sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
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
	const stripeWebhookEvents = coreTable(db, schemaStripeWebhookEvents);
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
		.where(and(ownsStripeWebhookLease(db, stripeWebhookEvents, input), guard));
}

export async function markStripeWebhookEventProcessed(
	db: DbClient,
	input: StripeWebhookLease & { outcome: string; now: string },
): Promise<boolean> {
	const stripeWebhookEvents = coreTable(db, schemaStripeWebhookEvents);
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
	const stripeWebhookEvents = coreTable(db, schemaStripeWebhookEvents);
	await db
		.update(stripeWebhookEvents)
		.set({
			status: "failed",
			leaseExpiresAt: null,
			lastError: input.error.slice(0, 2_000),
			updatedAt: input.now,
		})
		.where(ownsStripeWebhookLease(db, stripeWebhookEvents, input));
}
