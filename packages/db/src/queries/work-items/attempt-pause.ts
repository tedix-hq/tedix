import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import type { WorkActorType } from "../../schema/work-item-enums";
import {
	followLease,
	isPausedWorkAttempt,
	leaseUntil,
	noSuccessor,
	PAUSED_ATTEMPT_RUNTIME_STATE,
	readAttempt,
	readWorkAttemptPause,
	transitionEvent,
	type WorkAttemptPause,
	workVersionIs,
} from "./attempt-pause-transition";
import {
	getScopedWorkItem,
	WorkFactoryError,
	type WorkExecutor,
} from "./factory-state";

export { PAUSED_ATTEMPT_RUNTIME_STATE, type WorkAttemptPause };

const DEFAULT_ATTEMPT_PAUSE_HOLD_MS = 24 * 60 * 60_000;
const MAX_ATTEMPT_PAUSE_HOLD_MS = 7 * 24 * 60 * 60_000;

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
