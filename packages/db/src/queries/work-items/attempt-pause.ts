import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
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
import {
	getScopedWorkItem,
	WorkFactoryError,
	type WorkExecutor,
} from "./factory-state";

/**
 * A paused Attempt is stored in the reserved live state `waiting`, which no
 * other path writes. Adding a new value would need a work_attempts rebuild for
 * `chk_work_attempt_terminal_state`, and that rebuild exceeds D1's CPU limit.
 * `waiting` keeps the Attempt in `uniq_work_attempt_active`, so the Work keeps
 * its holder, executor and session fence; heartbeats are refused until resume.
 */
export const PAUSED_ATTEMPT_RUNTIME_STATE = "waiting" as const;

const DEFAULT_ATTEMPT_PAUSE_HOLD_MS = 24 * 60 * 60_000;
const MAX_ATTEMPT_PAUSE_HOLD_MS = 7 * 24 * 60 * 60_000;

export type WorkAttemptPause = {
	pausedAt: string;
	reason: string;
	workItemVersion: number;
	pausedBy: { type: WorkActorType; id: string; sessionId: string | null };
	resumedAt?: string;
};

function readWorkAttemptPause(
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
function isPausedWorkAttempt(
	attempt: Pick<WorkAttempt, "runtimeState" | "metadata">,
) {
	return (
		attempt.runtimeState === PAUSED_ATTEMPT_RUNTIME_STATE &&
		readWorkAttemptPause(attempt) !== null
	);
}

function noSuccessor(db: DbQueryClient) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`;
}

function workVersionIs(db: DbQueryClient, version: SQL | number) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const items = coreTable(db, d1WorkItems);
	return sql`EXISTS (SELECT 1 FROM ${items} paused_work WHERE paused_work.org_id=${workAttempts.orgId} AND paused_work.id=${workAttempts.workItemId} AND paused_work.version=${version})`;
}

function leaseUntil(db: DbQueryClient, requested: string) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return sql<string>`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${requested}, coalesce(${jsonRead(db, workAttempts.metadata, ["taskContract", "deadline"])}, ${requested}))`;
}

/**
 * Reservations follow the Attempt's new lease, fenced to the exact
 * transition this batch wrote (state plus its pause timestamp).
 */
function followLease(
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

function transitionEvent(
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

async function readAttempt(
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

/**
 * Pause the current running Attempt on a Work Item. The Attempt keeps its
 * identity, executor, session fence and reservations; its lease becomes the
 * pause hold, after which the ordinary expiry sweep ends it. Pausing creates
 * no settled Attempt, so it never counts against the Work's failure limit.
 *
 * `holder` fences the pause to the Attempt's own executor principal (another
 * runner process of the same agent); omit it only for an authorized steward.
 */
export async function pauseWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		requester: { type: WorkActorType; id: string; sessionId?: string | null };
		holder?: WorkExecutor;
		reason: string;
		expectedWorkItemVersion?: number;
		holdMs?: number;
		pausedAt?: string;
	},
): Promise<{ attempt: WorkAttempt; pause: WorkAttemptPause }> {
	const pausedAt = params.pausedAt ?? new Date().toISOString();
	const holdMs = params.holdMs ?? DEFAULT_ATTEMPT_PAUSE_HOLD_MS;
	if (
		!Number.isInteger(holdMs) ||
		holdMs < 60_000 ||
		holdMs > MAX_ATTEMPT_PAUSE_HOLD_MS
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"A pause hold must be between one minute and seven days",
		);
	const workItem = await getScopedWorkItem(db, params.orgId, params.workItemId);
	if (
		params.expectedWorkItemVersion !== undefined &&
		params.expectedWorkItemVersion !== workItem.version
	)
		throw new WorkFactoryError(
			"NOT_READY",
			`Work version is ${workItem.version}, not ${params.expectedWorkItemVersion}; the Attempt was not paused`,
		);
	const pause: WorkAttemptPause = {
		pausedAt,
		reason: params.reason,
		workItemVersion: workItem.version,
		pausedBy: {
			type: params.requester.type,
			id: params.requester.id,
			sessionId: params.requester.sessionId ?? null,
		},
	};
	const workAttempts = coreTable(db, d1WorkAttempts);
	const marker = sql`${jsonRead(db, workAttempts.metadata, ["pause", "pausedAt"])} = ${pausedAt}`;
	const requested = new Date(Date.parse(pausedAt) + holdMs).toISOString();
	const [rows] = await db.batch([
		db
			.update(workAttempts)
			.set({
				runtimeState: PAUSED_ATTEMPT_RUNTIME_STATE,
				expiresAt: leaseUntil(db, requested),
				version: sql`${workAttempts.version} + 1`,
				metadata: jsonWrite(db, workAttempts.metadata, ["pause"], pause),
			})
			.where(
				and(
					eq(workAttempts.id, params.attemptId),
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					eq(workAttempts.runtimeState, "running"),
					params.holder
						? eq(workAttempts.executorType, params.holder.type)
						: undefined,
					params.holder
						? eq(workAttempts.executorId, params.holder.id)
						: undefined,
					sql`${workAttempts.expiresAt} > ${pausedAt}`,
					noSuccessor(db),
					workVersionIs(db, workItem.version),
				),
			)
			.returning(),
		...followLease(db, {
			attemptId: params.attemptId,
			state: PAUSED_ATTEMPT_RUNTIME_STATE,
			marker,
		}),
		transitionEvent(db, {
			attemptId: params.attemptId,
			eventType: "attempt.paused",
			actor: pause.pausedBy,
			payload: {
				reason: pause.reason,
				workItemVersion: pause.workItemVersion,
				pausedUntil: requested,
			},
			at: pausedAt,
			state: PAUSED_ATTEMPT_RUNTIME_STATE,
			marker,
		}),
	]);
	const attempt = rows[0];
	if (attempt) return { attempt, pause };
	const current = await readAttempt(db, params);
	if (current && isPausedWorkAttempt(current))
		throw new WorkFactoryError(
			"NOT_READY",
			`Attempt ${params.attemptId} is already paused`,
		);
	if (
		current &&
		params.holder &&
		(current.executorType !== params.holder.type ||
			current.executorId !== params.holder.id)
	)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is held by another executor`,
		);
	throw new WorkFactoryError(
		"STALE_ATTEMPT",
		`Attempt ${params.attemptId} is not a running, current Attempt on this Work version`,
	);
}

/**
 * Resume a paused Attempt under its own lease identity. Only the holder's
 * exact executor and session fence may resume, and only on the Work version
 * the pause recorded: a revised Work refuses so the runner starts fresh.
 */
export async function resumeWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		leaseTtlMs: number;
		resumedAt?: string;
	},
): Promise<{ attempt: WorkAttempt; pause: WorkAttemptPause }> {
	const resumedAt = params.resumedAt ?? new Date().toISOString();
	const workAttempts = coreTable(db, d1WorkAttempts);
	const pausedVersion = jsonRead(
		db,
		workAttempts.metadata,
		["pause", "workItemVersion"],
		"number",
	);
	const marker = sql`${jsonRead(db, workAttempts.metadata, ["pause", "resumedAt"])} = ${resumedAt}`;
	const requested = new Date(
		Date.parse(resumedAt) + params.leaseTtlMs,
	).toISOString();
	const [rows] = await db.batch([
		db
			.update(workAttempts)
			.set({
				runtimeState: "running",
				heartbeatAt: resumedAt,
				expiresAt: leaseUntil(db, requested),
				version: sql`${workAttempts.version} + 1`,
				metadata: jsonWrite(
					db,
					workAttempts.metadata,
					["pause", "resumedAt"],
					resumedAt,
				),
			})
			.where(
				and(
					eq(workAttempts.id, params.attemptId),
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					eq(workAttempts.runtimeState, PAUSED_ATTEMPT_RUNTIME_STATE),
					eq(workAttempts.executorType, params.executor.type),
					eq(workAttempts.executorId, params.executor.id),
					params.sessionId
						? eq(workAttempts.executorSessionId, params.sessionId)
						: sql`${workAttempts.executorSessionId} IS NULL`,
					params.externalSessionKey
						? eq(workAttempts.externalSessionKey, params.externalSessionKey)
						: sql`${workAttempts.externalSessionKey} IS NULL`,
					sql`${workAttempts.expiresAt} > ${resumedAt}`,
					noSuccessor(db),
					workVersionIs(db, pausedVersion),
				),
			)
			.returning(),
		...followLease(db, {
			attemptId: params.attemptId,
			state: "running",
			marker,
		}),
		transitionEvent(db, {
			attemptId: params.attemptId,
			eventType: "attempt.resumed",
			actor: {
				type: params.executor.type === "human" ? "user" : params.executor.type,
				id: params.executor.id,
				sessionId: params.sessionId ?? null,
			},
			payload: { runtimeState: "running" },
			at: resumedAt,
			state: "running",
			marker,
		}),
	]);
	const attempt = rows[0];
	if (attempt) return { attempt, pause: readWorkAttemptPause(attempt)! };
	const current = await readAttempt(db, params);
	const pause = current && readWorkAttemptPause(current);
	if (!current || !pause || !isPausedWorkAttempt(current))
		throw new WorkFactoryError(
			"NOT_READY",
			`Attempt ${params.attemptId} is not paused`,
		);
	if (
		current.executorType !== params.executor.type ||
		current.executorId !== params.executor.id ||
		current.executorSessionId !== (params.sessionId ?? null) ||
		current.externalSessionKey !== (params.externalSessionKey ?? null)
	)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is held by another executor session`,
		);
	const workItem = await getScopedWorkItem(db, params.orgId, params.workItemId);
	if (workItem.version !== pause.workItemVersion)
		throw new WorkFactoryError(
			"NOT_READY",
			`WORK_VERSION_CHANGED: the Attempt paused on Work version ${pause.workItemVersion} and the Work is now version ${workItem.version}; it cannot resume. Settle it and start a new Attempt.`,
		);
	throw new WorkFactoryError(
		"STALE_ATTEMPT",
		`Attempt ${params.attemptId} is no longer current; its pause hold may have ended`,
	);
}

/** The current, unexpired Attempt on a Work Item in one live state. */
export async function findCurrentWorkItemAttempt(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		state: "running" | typeof PAUSED_ATTEMPT_RUNTIME_STATE;
		at?: string;
	},
): Promise<WorkAttempt | undefined> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return (
		await db
			.select()
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, p.orgId),
					eq(workAttempts.workItemId, p.workItemId),
					eq(workAttempts.runtimeState, p.state),
					sql`${workAttempts.expiresAt} > ${p.at ?? new Date().toISOString()}`,
					noSuccessor(db),
				),
			)
			.limit(1)
	)[0];
}

/** The API name of a stored runtime state: the paused state reads `paused`. */
export function presentedAttemptRuntimeState<T extends string>(
	state: T,
): T | "paused" {
	return state === PAUSED_ATTEMPT_RUNTIME_STATE ? "paused" : state;
}
