import { and, asc, inArray, isNotNull, lt } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { mcpTasks as schemaMcpTasks } from "../schema/mcp-tasks";

/** Finished rows stay readable this long after their TTL before deletion. */
export const MCP_TASK_DELETE_GRACE_MS = 24 * 60 * 60 * 1000;

export interface PruneExpiredMcpTasksOptions {
	batchSize?: number;
	maxBatches?: number;
}

export interface PruneExpiredMcpTasksResult {
	deletedRows: number;
	batches: number;
	/** `limit` when the batch cap stopped the run with rows possibly left. */
	stoppedBy: "drained" | "limit";
}

/**
 * Delete finished task rows (and their stored input and result copies) whose
 * expiry is older than the grace period. Open rows are never deleted, so a
 * running executor keeps its row.
 */
export async function pruneExpiredMcpTasks(
	db: DbQueryClient,
	now: Date,
	{ batchSize = 200, maxBatches = 10 }: PruneExpiredMcpTasksOptions = {},
): Promise<PruneExpiredMcpTasksResult> {
	const tasks = coreTable(db, schemaMcpTasks);
	const cutoff = new Date(
		now.getTime() - MCP_TASK_DELETE_GRACE_MS,
	).toISOString();
	let deletedRows = 0;
	for (let batch = 1; batch <= maxBatches; batch++) {
		const deleted = await db
			.delete(tasks)
			.where(
				// bound-params: a SQL subquery, not a caller-supplied list.
				inArray(
					tasks.id,
					db
						.select({ id: tasks.id })
						.from(tasks)
						.where(
							and(
								isNotNull(tasks.expiresAt),
								lt(tasks.expiresAt, cutoff),
								inArray(tasks.status, ["completed", "failed", "cancelled"]),
							),
						)
						.orderBy(asc(tasks.expiresAt), asc(tasks.id))
						.limit(batchSize),
				),
			)
			.returning({ id: tasks.id });
		deletedRows += deleted.length;
		if (deleted.length < batchSize)
			return { deletedRows, batches: batch, stoppedBy: "drained" };
	}
	return { deletedRows, batches: maxBatches, stoppedBy: "limit" };
}
