import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { workDue } from "../schema-pg/tables/work";

export type WorkDueRow = typeof workDue.$inferSelect;

/** Rows one tick claims; each handler binds at most this many ids. */
export const WORK_DUE_CLAIM_LIMIT = 50;

/**
 * One bounded, atomic claim. Expired claims remain eligible after a crash.
 * Kinds take turns: every due kind's oldest row comes before any kind's second
 * row. Oldest-first alone let rows that are due again every tick (for example
 * interaction reviews a handler skips) fill every slot, so a delegated run's
 * deadline sweep waited behind them until the 15-minute crash lease.
 */
export async function claimWorkDue(
	db: DbQueryClient,
	now: string,
	leaseUntil: string,
) {
	return db
		.update(workDue)
		.set({ leaseUntil })
		.where(sql`(${workDue.orgId}, ${workDue.kind}, ${workDue.objectId}) IN (
		SELECT org_id, kind, object_id FROM (
			SELECT org_id, kind, object_id, due_at,
				ROW_NUMBER() OVER (PARTITION BY kind ORDER BY due_at, org_id, object_id) AS kind_rank
			FROM work_due
			WHERE status='pending' AND due_at<=${now} AND lease_until<=${now}
		) AS ranked
		ORDER BY kind_rank, due_at, kind, org_id, object_id
		LIMIT ${WORK_DUE_CLAIM_LIMIT}
	)`)
		.returning();
}

/** Writers clear the claim when the object changes; an old finish cannot overwrite it. */
export async function releaseWorkDue(
	db: DbQueryClient,
	rows: WorkDueRow[],
	next: string,
	retire = false,
) {
	const statements = rows.map((row) => {
		const match = and(
			eq(workDue.orgId, row.orgId),
			eq(workDue.kind, row.kind),
			eq(workDue.objectId, row.objectId),
			eq(workDue.leaseUntil, row.leaseUntil),
			eq(workDue.dueAt, row.dueAt),
		);
		return retire
			? db.delete(workDue).where(match)
			: db.update(workDue).set({ dueAt: next, leaseUntil: "" }).where(match);
	});
	const [first, ...rest] = statements;
	if (first) await db.batch([first, ...rest]);
}
