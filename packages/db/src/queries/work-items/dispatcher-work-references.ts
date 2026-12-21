import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { personalWorkFeedPredicate } from "./personal-feed";

/** Resolve active and completed references without exposing another organization's Work. */
export async function listDispatcherWorkReferences(
	db: DbQueryClient,
	orgId: string,
	ids: ReadonlySet<string>,
) {
	if (!ids.size) return [];
	const w = coreTable(db, workItems);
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
				anyIds(db, w.id, [...ids]),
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
	const a = coreTable(db, workAttempts);
	const w = coreTable(db, workItems);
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
			>`${jsonRead(db, a.metadata, ["machineReporterId"])}`.as(
				"attempt_reporter_id",
			),
			lane: sql<
				string | null
			>`${jsonRead(db, a.metadata, ["dispatcherLane"])}`.as("attempt_lane"),
		})
		.from(a)
		.innerJoin(w, and(eq(w.orgId, a.orgId), eq(w.id, a.workItemId)))
		.where(
			and(
				// D1 otherwise prefers the org/time index to probing the reported IDs.
				eq(sqliteIndexHint(db, a.orgId), params.orgId),
				anyIds(db, a.id, [...params.attemptIds]),
				params.excludeProjectId
					? or(isNull(w.projectId), ne(w.projectId, params.excludeProjectId))
					: undefined,
				params.viewerUserId
					? personalWorkFeedPredicate(db, params.viewerUserId)
					: undefined,
			),
		);
}
