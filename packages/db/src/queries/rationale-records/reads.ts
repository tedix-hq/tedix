import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { anyIds } from "../../core-store/pg-sql";
import { tediRationaleRecords } from "../../schema-pg/tables/tedis";
import { type DecisionReader, decisionReadableBy } from "./readable-by";

type TediRationaleRecord = typeof tediRationaleRecords.$inferSelect;

/**
 * Get a single rationale record by ID. `null` reads it for its own writer
 * (completing a record), never for an answer to somebody.
 */
export async function getRationaleRecordById(
	db: DbClient,
	id: string,
	reader: DecisionReader | null,
): Promise<TediRationaleRecord | undefined> {
	const results = await db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.id, id),
				reader ? decisionReadableBy(reader) : undefined,
			),
		);
	return results[0];
}

/** Which of these decisions the reader may read. */
export async function listReadableRationaleIds(
	db: DbClient,
	orgId: string,
	ids: readonly string[],
	reader: DecisionReader,
): Promise<Set<string>> {
	if (!ids.length) return new Set();
	const rows = await db
		.select({ id: tediRationaleRecords.id })
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.orgId, orgId),
				anyIds(tediRationaleRecords.id, [...new Set(ids)]),
				decisionReadableBy(reader),
			),
		);
	return new Set(rows.map((row) => row.id));
}

/**
 * Get the rationale chain for a tedi — recent records showing decision patterns
 */
export async function getRationaleChain(
	db: DbClient,
	tediId: string,
	limit: number | undefined,
	orgId: string | undefined,
	reader: DecisionReader,
): Promise<TediRationaleRecord[]> {
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				orgId ? eq(tediRationaleRecords.orgId, orgId) : undefined,
				decisionReadableBy(reader),
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(limit ?? 20);
}

/**
 * Get recent completed rationale records for the same tedi + category.
 * Returns records where outcomeStatus != 'pending', ordered by createdAt desc.
 * Used to provide contrastive examples (what worked, what failed) before new decisions.
 */
export async function getRecentCompletedByCategory(
	db: DbClient,
	tediId: string,
	category: string,
	limit: number,
	reader: DecisionReader,
): Promise<TediRationaleRecord[]> {
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				eq(tediRationaleRecords.category, category),
				decisionReadableBy(reader),
				sql`${tediRationaleRecords.outcomeStatus} <> 'pending'`,
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(limit);
}

/**
 * Phase 4: Detect approval fatigue — 100% success rate over N recent decisions
 * with no failures or edits. Returns the count of consecutive successes.
 * When count >= threshold, the caller should suggest autonomous promotion.
 */
export async function detectApprovalFatigue(
	db: DbClient,
	tediId: string,
	windowSize = 20,
): Promise<{
	consecutiveSuccesses: number;
	totalInWindow: number;
	fatigueDetected: boolean;
}> {
	const recent = await db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				ne(tediRationaleRecords.outcomeStatus, "pending"),
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(windowSize);

	if (recent.length < windowSize) {
		return {
			consecutiveSuccesses: 0,
			totalInWindow: recent.length,
			fatigueDetected: false,
		};
	}

	let consecutiveSuccesses = 0;
	for (const record of recent) {
		if (record.outcomeStatus === "success") {
			consecutiveSuccesses++;
		} else {
			break;
		}
	}

	return {
		consecutiveSuccesses,
		totalInWindow: recent.length,
		fatigueDetected: consecutiveSuccesses >= windowSize,
	};
}

/**
 * Phase 6a: Get recent FAILED rationale records for the same tedi + category.
 * Surfaces failure history so the tedi sees what went wrong before making decisions.
 */
export async function getRecentFailedByCategory(
	db: DbClient,
	tediId: string,
	category: string,
	limit: number,
	reader: DecisionReader,
): Promise<TediRationaleRecord[]> {
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				eq(tediRationaleRecords.category, category),
				decisionReadableBy(reader),
				eq(tediRationaleRecords.outcomeStatus, "failure"),
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(limit);
}

/**
 * Phase 6a: Get the most recent attempt of the same action (by action string prefix).
 * Shows the tedi what happened last time it tried this exact action.
 */
export async function getLastAttemptByAction(
	db: DbClient,
	tediId: string,
	action: string,
	reader: DecisionReader,
): Promise<TediRationaleRecord | null> {
	const results = await db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				eq(tediRationaleRecords.action, action),
				decisionReadableBy(reader),
				ne(tediRationaleRecords.outcomeStatus, "pending"),
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(1);
	return results[0] ?? null;
}
