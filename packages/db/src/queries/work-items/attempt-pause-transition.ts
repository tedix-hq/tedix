import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workAttempts,
	workBudgetReservations as budgets,
	workEvents,
	workItems,
	workResourceReservations as resources,
} from "../../schema-pg/tables/work";
import type { WorkAttempt } from "../../schema/work-attempts";
import type { WorkActorType } from "../../schema/work-item-enums";

/**
 * A paused Attempt is stored in the reserved live state `waiting`.
 * `waiting` keeps the Attempt in `uniq_work_attempt_active`, so the Work keeps
 * its holder, executor and session fence; heartbeats are refused until resume.
 */
export const PAUSED_ATTEMPT_RUNTIME_STATE = "waiting" as const;

export type WorkAttemptPause = {
	pausedAt: string;
	reason: string;
	workItemVersion: number;
	pausedBy: { type: WorkActorType; id: string; sessionId: string | null };
	resumedAt?: string;
};

export function readWorkAttemptPause(
	attempt: Pick<WorkAttempt, "metadata">,
): WorkAttemptPause | null {
	const pause = attempt.metadata.pause;
	if (!pause || typeof pause !== "object" || Array.isArray(pause)) return null;
	if (
		typeof pause.pausedAt !== "string" ||
		typeof pause.workItemVersion !== "number"
	)
		return null;
	return pause as unknown as WorkAttemptPause;
}

/** True for an Attempt that is paused now (not one that resumed). */
export function isPausedWorkAttempt(
	attempt: Pick<WorkAttempt, "runtimeState" | "metadata">,
) {
	return (
		attempt.runtimeState === PAUSED_ATTEMPT_RUNTIME_STATE &&
		readWorkAttemptPause(attempt) !== null
	);
}

export function noSuccessor() {
	return sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`;
}

export function workVersionIs(version: SQL | number) {
	return sql`EXISTS (SELECT 1 FROM ${workItems} paused_work WHERE paused_work.org_id=${workAttempts.orgId} AND paused_work.id=${workAttempts.workItemId} AND paused_work.version=${version})`;
}

export function leaseUntil(requested: string) {
	return sql<string>`LEAST(${requested}, coalesce(${workAttempts.metadata} #>> '{taskContract,deadline}', ${requested}))`;
}

/** Prove this transaction wrote the Attempt, even when timestamps are reused. */
export function attemptWrittenInBatch() {
	return sql`${workAttempts}.xmin = pg_current_xact_id_if_assigned()::xid`;
}

/** Reservations follow the lease written by the current atomic batch. */
export function followLease(
	db: DbQueryClient,
	p: { attemptId: string; state: "waiting" | "running" },
) {
	const admission = db
		.select({ admissionId: workAttempts.admissionId })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.id, p.attemptId),
				eq(workAttempts.runtimeState, p.state),
				attemptWrittenInBatch(),
			),
		);
	const expiresAt = sql`(SELECT expires_at FROM work_attempts WHERE id=${p.attemptId})`;
	return [
		db
			.update(resources)
			.set({ expiresAt, version: sql`${resources.version} + 1` })
			.where(
				and(
					eq(resources.state, "active"),
					eq(resources.admissionId, admission),
				),
			),
		db
			.update(budgets)
			.set({ expiresAt, version: sql`${budgets.version} + 1` })
			.where(
				and(eq(budgets.state, "active"), eq(budgets.admissionId, admission)),
			),
	] as const;
}

export function transitionEvent(
	db: DbQueryClient,
	p: {
		attemptId: string;
		eventType: "attempt.paused" | "attempt.resumed";
		actor: { type: WorkActorType; id: string; sessionId: string | null };
		payload: Record<string, JsonValue>;
		at: string;
		state: "waiting" | "running";
	},
) {
	return db.insert(workEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				orgId: workAttempts.orgId,
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				eventType: sql<string>`${p.eventType}`.as("event_type"),
				actorType: sql<WorkActorType>`${p.actor.type}`.as("actor_type"),
				actorId: sql<string>`${p.actor.id}`.as("actor_id"),
				actorSessionId: sql<string | null>`${p.actor.sessionId}`.as(
					"actor_session_id",
				),
				payload: sql<
					Record<string, JsonValue>
				>`${sql.param(p.payload, workEvents.payload)}::jsonb`.as("payload"),
				occurredAt: sql<string>`${p.at}`.as("occurred_at"),
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.id, p.attemptId),
					eq(workAttempts.runtimeState, p.state),
					attemptWrittenInBatch(),
				),
			),
	);
}

export async function readAttempt(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; attemptId: string },
) {
	return (
		await db
			.select()
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.id, p.attemptId),
					eq(workAttempts.orgId, p.orgId),
					eq(workAttempts.workItemId, p.workItemId),
				),
			)
			.limit(1)
	)[0];
}
