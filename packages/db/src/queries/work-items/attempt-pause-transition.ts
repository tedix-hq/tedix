import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter, jsonRead } from "../../core-store/dialect";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import type { WorkActorType } from "../../schema/work-item-enums";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workBudgetReservations as d1WorkBudgetReservations,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";

/**
 * A paused Attempt is stored in the reserved live state `waiting`, which no
 * other path writes. Adding a new value would need a work_attempts rebuild for
 * `chk_work_attempt_terminal_state`, and that rebuild exceeds D1's CPU limit.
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

export function noSuccessor(db: DbQueryClient) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`;
}

export function workVersionIs(db: DbQueryClient, version: SQL | number) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const items = coreTable(db, d1WorkItems);
	return sql`EXISTS (SELECT 1 FROM ${items} paused_work WHERE paused_work.org_id=${workAttempts.orgId} AND paused_work.id=${workAttempts.workItemId} AND paused_work.version=${version})`;
}

export function leaseUntil(db: DbQueryClient, requested: string) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return sql<string>`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${requested}, coalesce(${jsonRead(db, workAttempts.metadata, ["taskContract", "deadline"])}, ${requested}))`;
}

/**
 * Reservations follow the Attempt's new lease, fenced to the exact
 * transition this batch wrote (state plus its pause timestamp).
 */
export function followLease(
	db: DbQueryClient,
	p: { attemptId: string; state: "waiting" | "running"; marker: SQL },
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const resources = coreTable(db, d1WorkResourceReservations);
	const budgets = coreTable(db, d1WorkBudgetReservations);
	const admission = db
		.select({ admissionId: workAttempts.admissionId })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.id, p.attemptId),
				eq(workAttempts.runtimeState, p.state),
				p.marker,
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
		marker: SQL;
	},
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workEvents = coreTable(db, d1WorkEvents);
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
				>`${jsonParameter(db, p.payload)}`.as("payload"),
				occurredAt: sql<string>`${p.at}`.as("occurred_at"),
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.id, p.attemptId),
					eq(workAttempts.runtimeState, p.state),
					p.marker,
				),
			),
	);
}

export async function readAttempt(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; attemptId: string },
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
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
