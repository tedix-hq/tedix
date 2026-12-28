import { and, asc, eq, sql, type SQLWrapper } from "drizzle-orm";
import { anyIds, jsonRead } from "../../core-store/pg-sql";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	workAttempts,
	workEvents,
	workItems,
} from "../../schema-pg/tables/work";

const isLane = sql`${jsonRead(workAttempts.metadata, ["lane"], "boolean")} IS TRUE`;

function instant(value: SQLWrapper | string) {
	return sql`extract(epoch FROM (${value})::timestamptz)`;
}

export type LaneState =
	| "ready"
	| "needs-human"
	| "blocked"
	| "stale"
	| "failed"
	| "done";

export async function readLaneStates(
	db: DbQueryClient,
	orgId: string,
	attemptIds: readonly string[],
	now: string,
): Promise<Map<string, LaneState | null>> {
	const states = new Map<string, LaneState | null>();
	if (attemptIds.length === 0) return states;
	const rows = await db
		.select({
			attemptId: sql<string>`${workAttempts.id}`.as("attempt_id"),
			state: sql<LaneState | null>`CASE
		WHEN NOT coalesce(${isLane}, FALSE) THEN NULL
		WHEN ${workAttempts.outcome} IN ('failed','expired','cancelled') OR ${workAttempts.expiresAt} <= ${now} AND ${workAttempts.outcome} IS NULL THEN 'failed'
		WHEN ${workAttempts.outcome} IS NULL AND ${workAttempts.runtimeState} <> 'waiting' AND ${instant(now)} >= (${instant(workAttempts.heartbeatAt)} + ${instant(workAttempts.expiresAt)}) / 2 THEN 'stale'
		WHEN EXISTS (SELECT 1 FROM work_interactions i WHERE i.org_id=${workAttempts.orgId} AND i.work_item_id=${workAttempts.workItemId} AND i.status='open' AND i.target_type='user' AND i.kind IN ('question','input','handoff') AND (i.expires_at IS NULL OR i.expires_at>${now})) THEN 'needs-human'
		WHEN EXISTS (SELECT 1 FROM agent_session_requests r JOIN external_agent_principals p ON p.organization_id=r.organization_id AND p.credential_binding_type='owner_user' AND p.credential_binding_id=r.user_id WHERE r.organization_id=${workAttempts.orgId} AND p.id=${workAttempts.executorId} AND r.harness || ':' || r.session_key=${workAttempts.externalSessionKey} AND r.project_id=${workItems.projectId} AND r.status_changed_at>=${workAttempts.startedAt} AND r.status='waiting_on_user') THEN 'blocked'
		WHEN ${workAttempts.outcome}='succeeded' THEN 'done'
		WHEN ${workAttempts.runtimeState}='waiting' OR ${workItems.disposition}='cancelled' THEN 'blocked'
		ELSE 'ready' END`.as("lane_state"),
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workAttempts.orgId),
				eq(workItems.id, workAttempts.workItemId),
			),
		)
		.where(
			and(eq(workAttempts.orgId, orgId), anyIds(workAttempts.id, attemptIds)),
		);
	for (const row of rows) states.set(row.attemptId, row.state);
	return states;
}

/** N is half the server-issued lease; expiry at 2N remains the Work fence. */
export async function recordStaleLanes(
	db: DbQueryClient,
	now: string,
	scope?: { orgId: string; ids: string[] },
) {
	const due = and(
		scope
			? and(
					eq(workAttempts.orgId, scope.orgId),
					anyIds(workAttempts.id, scope.ids),
				)
			: undefined,
		eq(workAttempts.executorType, "external_agent"),
		isLane,
		sql`${workAttempts.outcome} IS NULL`,
		// An Attempt without an outcome is in one of these states
		// (chk_work_attempt_terminal_state), so this changes no result. It
		// is uniq_work_attempt_active's own condition, word for word, and
		// lets the sweep read the few live Attempts instead of every Attempt
		// ever made.
		sql`${workAttempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')`,
		// A paused Attempt ('waiting') sends no heartbeats until it resumes.
		sql`${workAttempts.runtimeState} <> 'waiting'`,
		sql`(${instant(workAttempts.heartbeatAt)} + ${instant(workAttempts.expiresAt)}) / 2 <= ${instant(now)}`,
		sql`NOT EXISTS (SELECT 1 FROM work_events e WHERE e.org_id = ${workAttempts.orgId} AND e.attempt_id = ${workAttempts.id} AND e.event_type = 'lane.stale' AND ${jsonRead(sql`e.payload`, ["heartbeatAt"])} = ${workAttempts.heartbeatAt})`,
	);
	const candidates = await db
		.select({
			id: workAttempts.id,
			orgId: workAttempts.orgId,
			workItemId: workAttempts.workItemId,
			heartbeatAt: workAttempts.heartbeatAt,
		})
		.from(workAttempts)
		.where(due)
		.orderBy(asc(workAttempts.heartbeatAt), asc(workAttempts.id))
		.limit(100);
	let recorded = 0;
	for (const candidate of candidates) {
		const rows = await db
			.insert(workEvents)
			.select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: workAttempts.orgId,
						workItemId: workAttempts.workItemId,
						attemptId: sql<string>`${workAttempts.id}`.as("attempt_id"),
						eventType: sql<string>`'lane.stale'`.as("event_type"),
						actorType: sql<string>`'system'`.as("actor_type"),
						actorId: sql<string>`'tedix'`.as("actor_id"),
						payload:
							sql<string>`jsonb_build_object('heartbeatAt', ${workAttempts.heartbeatAt})`.as(
								"payload",
							),
						occurredAt: sql<string>`${now}`.as("occurred_at"),
					})
					.from(workAttempts)
					.where(
						and(
							due,
							eq(workAttempts.id, candidate.id),
							eq(workAttempts.orgId, candidate.orgId),
							eq(workAttempts.heartbeatAt, candidate.heartbeatAt),
						),
					),
			)
			.returning({ id: workEvents.id });
		recorded += rows.length;
		if (rows.length) noteWorkItemChange(candidate.orgId, candidate.workItemId);
	}
	return recorded;
}
