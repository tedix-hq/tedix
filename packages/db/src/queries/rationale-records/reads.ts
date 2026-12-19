import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type TediRationaleRecord,
	tediRationaleRecords as schemaTediRationaleRecords,
} from "../../schema/rationale-records";

/**
 * Get a single rationale record by ID
 */
export async function getRationaleRecordById(
	db: DbClient,
	id: string,
): Promise<TediRationaleRecord | undefined> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const results = await db
		.select()
		.from(tediRationaleRecords)
		.where(eq(tediRationaleRecords.id, id));
	return results[0];
}

/**
 * Get the rationale chain for a tedi — recent records showing decision patterns
 */
export async function getRationaleChain(
	db: DbClient,
	tediId: string,
	limit = 20,
	orgId?: string,
): Promise<TediRationaleRecord[]> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			orgId
				? and(
						eq(tediRationaleRecords.tediId, tediId),
						eq(tediRationaleRecords.orgId, orgId),
					)
				: eq(tediRationaleRecords.tediId, tediId),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(limit);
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
	limit = 5,
): Promise<TediRationaleRecord[]> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				eq(tediRationaleRecords.category, category),
				// A literal lets SQLite prove the partial-index predicate at prepare time.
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
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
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
	limit = 5,
): Promise<TediRationaleRecord[]> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				eq(tediRationaleRecords.category, category),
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
): Promise<TediRationaleRecord | null> {
	const tediRationaleRecords = coreTable(db, schemaTediRationaleRecords);
	const results = await db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.tediId, tediId),
				eq(tediRationaleRecords.action, action),
				ne(tediRationaleRecords.outcomeStatus, "pending"),
			),
		)
		.orderBy(desc(tediRationaleRecords.createdAt))
		.limit(1);
	return results[0] ?? null;
}
