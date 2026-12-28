import { anyIds, jsonRead } from "../../core-store/pg-sql";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { personalWorkFeedPredicate } from "./personal-feed";

/** Resolve active and completed references without exposing another organization's Work. */
export async function listDispatcherWorkReferences(
	db: DbQueryClient,
	orgId: string,
	ids: ReadonlySet<string>,
) {
	if (!ids.size) return [];
	const w = workItems;
	return db
		.select({
			id: w.id,
			title: w.title,
			priority: w.priority,
			disposition: w.disposition,
			completedAt: w.completedAt,
		})
		.from(w)
		.where(
			and(
				eq(w.orgId, orgId),
				anyIds(w.id, [...ids]),
				inArray(w.disposition, ["accepted", "completed"]),
			),
		);
}

/** Resolve only the exact Attempts named by the lane snapshots, including settled failures. */
export async function listDispatcherAdmissionReferences(
	db: DbQueryClient,
	params: {
		orgId: string;
		attemptIds: ReadonlySet<string>;
		excludeProjectId?: string;
		viewerUserId?: string;
	},
) {
	if (!params.attemptIds.size) return [];
	const a = workAttempts;
	const w = workItems;
	return db
		.select({
			attemptId: a.id,
			workItemId: a.workItemId,
			startedAt: a.startedAt,
			finishedAt: a.finishedAt,
			runtimeState: a.runtimeState,
			outcome: a.outcome,
			reporterId: sql<
				string | null
			>`${jsonRead(a.metadata, ["machineReporterId"])}`.as(
				"attempt_reporter_id",
			),
			lane: sql<string | null>`${jsonRead(a.metadata, ["dispatcherLane"])}`.as(
				"attempt_lane",
			),
		})
		.from(a)
		.innerJoin(w, and(eq(w.orgId, a.orgId), eq(w.id, a.workItemId)))
		.where(
			and(
				// D1 otherwise prefers the org/time index to probing the reported IDs.
				eq(a.orgId, params.orgId),
				anyIds(a.id, [...params.attemptIds]),
				params.excludeProjectId
					? or(isNull(w.projectId), ne(w.projectId, params.excludeProjectId))
					: undefined,
				params.viewerUserId
					? personalWorkFeedPredicate(db, params.viewerUserId)
					: undefined,
			),
		);
}
