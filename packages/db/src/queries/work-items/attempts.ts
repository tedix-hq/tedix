import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	workAdmissions as d1WorkAdmissions,
	workBudgetReservations as d1WorkBudgetReservations,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import {
	rethrowWorkAdmissionWriteError,
	type PreparedWorkAdmission,
} from "./admission-record";
import {
	buildAttemptExpiryStatements,
	priceTimedOutAttempt,
	selectTimedOutAttempt,
	type RunnerSamplePricer,
} from "./attempt-expiry";
import {
	laneDispatchHasNoSettledResult,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { buildMarkAttemptOutcomesReworked } from "./attempt-outcome-insert";
import { workAttemptCallerMetadata } from "./attempt-settlement-metadata";
import {
	workDelegationAncestors,
	rootAttemptBudgetAvailable,
} from "./child-delegation-tree";
import { workUndatedDeferralWait } from "./deferral";
import { workWaitsForChildren } from "./dependency-readiness";
import {
	ACTIVE_ATTEMPT_STATES,
	getScopedWorkItem,
	requireScopedWorkItem,
	selectScopedWorkItem,
	WorkFactoryError,
	type WorkExecutor,
} from "./factory-state";
import { isReviewExcludedSession } from "./hand-in";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { placementReleaseStatements } from "./idle-reassignment";
import { workRunBlockWait } from "./run-block-waits";

async function assertLaneHasNoSettledResult(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string },
) {
	const workItems = coreTable(db, d1WorkItems);
	const [row] = await db
		.select({ available: laneDispatchHasNoSettledResult(db).as("available") })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.id, params.workItemId),
			),
		)
		.limit(1);
	if (row && !row.available)
		throw new WorkFactoryError(
			"NOT_READY",
			"This Work version already has a settled result. Close the Work or revise it to request another run.",
		);
}

export async function startWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		admissionId: string;
		admission?: PreparedWorkAdmission;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		runId?: string;
		expiresAt: string;
		metadata?: Record<string, JsonValue>;
		startedAt?: string;
		/** Prices the last runner sample of the elapsed Attempt this start reaps. */
		priceRunnerSample: RunnerSamplePricer;
		recordPhase?: (phase: "lease" | "insertAndEvents") => void;
	},
): Promise<{ workItem: WorkItem; attempt: WorkAttempt; resumed: boolean }> {
	const startedAt = params.startedAt ?? new Date().toISOString();
	noteWorkItemChange(params.orgId, params.workItemId);
	const expiresAt = params.admission?.expiresAt ?? params.expiresAt;
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const workItems = coreTable(db, d1WorkItems);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const workEvents = coreTable(db, d1WorkEvents);
	const releaseLosingReservations = async () => {
		await db.batch([
			db
				.update(workResourceReservations)
				.set({
					state: "released",
					settledAt: startedAt,
					version: sql`${workResourceReservations.version} + 1`,
				})
				.where(
					and(
						eq(workResourceReservations.orgId, params.orgId),
						eq(workResourceReservations.admissionId, params.admissionId),
						eq(workResourceReservations.state, "active"),
					),
				),
			db
				.update(workBudgetReservations)
				.set({
					state: "released",
					settledAt: startedAt,
					version: sql`${workBudgetReservations.version} + 1`,
				})
				.where(
					and(
						eq(workBudgetReservations.orgId, params.orgId),
						eq(workBudgetReservations.admissionId, params.admissionId),
						eq(workBudgetReservations.state, "active"),
					),
				),
		]);
	};
	if (
		params.executor.type === "external_agent" &&
		(!params.sessionId || !params.externalSessionKey)
	) {
		throw new WorkFactoryError(
			"NOT_READY",
			"External attempts require a verified session id and immutable external session key",
		);
	}
	const selectExisting = db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.admissionId, params.admissionId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
			),
		)
		.limit(1);
	const selectWork = selectScopedWorkItem(db, params.orgId, params.workItemId);
	// The reaped lease remains fenced to this exact row and version at write time.
	const [[existing], [current], [elapsed]] = await db.batch([
		selectExisting,
		selectWork,
		selectTimedOutAttempt(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			at: startedAt,
		}),
	]);
	const currentWork = requireScopedWorkItem(current, params.workItemId);
	if (existing && (!existing.expiresAt || existing.expiresAt > startedAt)) {
		return { workItem: currentWork, attempt: existing, resumed: true };
	}
	if (currentWork.handedInAt)
		throw new WorkFactoryError(
			"NOT_READY",
			"This Work Item already has a settled result",
		);
	if (
		isReviewExcludedSession(currentWork, {
			sessionId: params.sessionId,
			sessionKey: params.externalSessionKey,
		})
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"The session that handed in the result cannot check it; start a fresh session",
		);
	const rootWork = (await workDelegationAncestors(db, currentWork)).at(-1)!;
	const attemptId = crypto.randomUUID();
	const releasePlacement =
		params.executor.type === "external_agent" &&
		params.sessionId &&
		params.externalSessionKey
			? await placementReleaseStatements(db, currentWork, {
					attemptId,
					startedAt,
					principalId: params.executor.id,
					sessionId: params.sessionId,
					externalSessionKey: params.externalSessionKey,
				})
			: [];
	const timedOut = await priceTimedOutAttempt(
		elapsed,
		params.priceRunnerSample,
	);
	params.recordPhase?.("lease");
	const [
		expireTimedOut,
		expireTimedOutResources,
		consumeTimedOutBudgets,
		expiryEvent,
		expiryOutcome,
	] = timedOut
		? buildAttemptExpiryStatements(db, {
				timedOut,
				at: startedAt,
				reapedBy: "admission",
				...(timedOut.runnerMetrics && {
					runnerMetrics: timedOut.runnerMetrics,
				}),
			})
		: buildAttemptExpiryStatements(db, {
				// No elapsed lease: keep the batch shape static with statements
				// whose primary-key predicate cannot match any row.
				timedOut: {
					id: "",
					admissionId: null,
					orgId: params.orgId,
					workItemId: params.workItemId,
					expiresAt: null,
					version: 0,
				},
				at: startedAt,
				reapedBy: "admission",
			});
	const insertAttempt = db
		.insert(workAttempts)
		.select(
			db
				.select({
					id: sql<string>`${attemptId}`.as("id"),
					admissionId: sql`${workAdmissions.id}`
						.mapWith(workAdmissions.id)
						.as("admission_id"),
					workItemId: sql`${workItems.id}`
						.mapWith(workItems.id)
						.as("work_item_id"),
					orgId: sql`${workItems.orgId}`.mapWith(workItems.orgId).as("org_id"),
					executorType: sql<
						"human" | "tedi" | "external_agent"
					>`${params.executor.type}`.as("executor_type"),
					executorId: sql<string>`${params.executor.id}`.as("executor_id"),
					executorSessionId: sql<string | null>`${params.sessionId ?? null}`.as(
						"executor_session_id",
					),
					externalSessionKey: sql<
						string | null
					>`${params.externalSessionKey ?? null}`.as("external_session_key"),
					runId: sql<string | null>`${params.runId ?? null}`.as("run_id"),
					runtimeState: sql<"running">`'running'`.as("runtime_state"),
					outcome: sql<null>`NULL`.as("outcome"),
					attemptNumber:
						sql<number>`COALESCE((SELECT MAX(prior.attempt_number) + 1 FROM work_attempts AS prior WHERE prior.org_id = ${params.orgId} AND prior.work_item_id = ${params.workItemId}), 1)`.as(
							"attempt_number",
						),
					startedAt: sql<string>`${startedAt}`.as("started_at"),
					heartbeatAt: sql<string>`${startedAt}`.as("heartbeat_at"),
					expiresAt: sql<string>`${expiresAt}`.as("expires_at"),
					finishedAt: sql<null>`NULL`.as("finished_at"),
					summary: sql<null>`NULL`.as("summary"),
					version: sql<number>`1`.as("version"),
					metadata: sql<Record<string, JsonValue>>`${
						coreStore(db) === "postgres"
							? // `||` merges at the top level; caller metadata never carries taskContract.
								sql`${jsonParameter(db, workAttemptCallerMetadata(params.metadata))} || jsonb_build_object('taskContract', (SELECT payload #> '{taskContract}' FROM work_events WHERE id=${workAdmissions.id} AND org_id=${workAdmissions.orgId} AND work_item_id=${workAdmissions.workItemId} AND event_type='admission.task_contract' AND coalesce(CASE jsonb_typeof(payload #> '{defaulted}') WHEN 'boolean' THEN CASE WHEN (payload #>> '{defaulted}')::boolean THEN 1 ELSE 0 END WHEN 'number' THEN (payload #>> '{defaulted}')::numeric ELSE 0 END, 0)=0))`
							: sql`json_patch(${JSON.stringify(workAttemptCallerMetadata(params.metadata))}, json_object('taskContract', json_extract((SELECT payload FROM work_events WHERE id=${workAdmissions.id} AND org_id=${workAdmissions.orgId} AND work_item_id=${workAdmissions.workItemId} AND event_type='admission.task_contract' AND coalesce(json_extract(payload, '$.defaulted'),0)=0), '$.taskContract')))`
					}`.as("metadata"),
				})
				.from(workAdmissions)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workAdmissions.orgId),
						eq(workItems.id, workAdmissions.workItemId),
					),
				)
				.where(
					and(
						eq(workAdmissions.id, params.admissionId),
						eq(workAdmissions.orgId, params.orgId),
						eq(workAdmissions.workItemId, params.workItemId),
						eq(workAdmissions.decision, "admitted"),
						eq(workAdmissions.executorType, params.executor.type),
						eq(workAdmissions.executorId, params.executor.id),
						params.sessionId
							? eq(workAdmissions.executorSessionId, params.sessionId)
							: isNull(workAdmissions.executorSessionId),
						params.externalSessionKey
							? eq(workAdmissions.externalSessionKey, params.externalSessionKey)
							: isNull(workAdmissions.externalSessionKey),
						eq(workItems.version, workAdmissions.workItemVersion),
						eq(
							workItems.admissionSpecRevision,
							workAdmissions.admissionSpecRevision,
						),
						eq(workItems.disposition, "accepted"),
						rootAttemptBudgetAvailable(
							db,
							params.orgId,
							rootWork.id,
							startedAt,
						),
						workAttemptLimitAvailable(db),
						sql`NOT ${workWaitsForChildren(db, workItems)}`,
						sql`${laneRetryBackoff(db, startedAt)} IS NULL`,
						sql`NOT ${workHasUnresolvedHumanInteraction(db, startedAt)}`,
						sql`${workRunBlockWait(db, startedAt)} IS NULL`,
						sql`${workUndatedDeferralWait(db)} IS NULL`,
						params.metadata?.lane === true
							? laneDispatchHasNoSettledResult(db)
							: undefined,
					),
				),
		)
		.returning();
	const startEvent = db.insert(workEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				orgId: workAttempts.orgId,
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				eventType: sql<string>`'attempt.started'`.as("event_type"),
				actorType: sql<
					"user" | "tedi" | "external_agent"
				>`CASE WHEN ${workAttempts.executorType}='human' THEN 'user' ELSE ${workAttempts.executorType} END`.as(
					"actor_type",
				),
				actorId: workAttempts.executorId,
				actorSessionId: workAttempts.executorSessionId,
				payload: sql<
					Record<string, JsonValue>
				>`${jsonParameter(db, { runtimeState: "running" })}`.as("payload"),
				occurredAt: sql<string>`${startedAt}`.as("occurred_at"),
			})
			.from(workAttempts)
			.where(eq(workAttempts.id, attemptId)),
	);
	// D1 batch is the transaction primitive: expiring the timed-out authority and
	// acquiring its unique active slot must either both commit or neither commit.
	let attempt: WorkAttempt | undefined;
	let updatedWork: WorkItem | undefined;
	try {
		const admissionStatements = params.admission?.statements ?? [];
		// A missing Attempt must abort the batch, including all reservations.
		const requiredStartEvent = params.admission
			? db.insert(workEvents).values({
					id: crypto.randomUUID(),
					orgId: sql<string>`(SELECT org_id FROM work_attempts WHERE id=${attemptId})`,
					workItemId: params.workItemId,
					attemptId,
					eventType: "attempt.started",
					actorType:
						params.executor.type === "human" ? "user" : params.executor.type,
					actorId: params.executor.id,
					actorSessionId: params.sessionId,
					payload: { runtimeState: "running" },
					occurredAt: startedAt,
				})
			: startEvent;
		const results = await db.batch([
			expireTimedOut,
			expireTimedOutResources,
			consumeTimedOutBudgets,
			expiryEvent,
			...admissionStatements,
			insertAttempt,
			requiredStartEvent,
			...releasePlacement,
			// Reads the reservations settled above; fenced to the expired row.
			expiryOutcome,
			// Marks earlier settled Attempts reworked only when this batch's
			// insert actually admitted the successor.
			buildMarkAttemptOutcomesReworked(db, {
				orgId: params.orgId,
				workItemId: params.workItemId,
				attemptId,
				at: startedAt,
			}),
			selectWork,
		]);
		params.recordPhase?.("insertAndEvents");
		updatedWork = (results.at(-1) as WorkItem[])[0];
		attempt = (results[4 + admissionStatements.length] as WorkAttempt[])[0];
	} catch (error) {
		if (params.metadata?.lane === true)
			await assertLaneHasNoSettledResult(db, params);
		if (params.admission) rethrowWorkAdmissionWriteError(error);
		const winner = (
			await db
				.select({ id: workAttempts.id })
				.from(workAttempts)
				.where(
					and(
						eq(workAttempts.orgId, params.orgId),
						eq(workAttempts.workItemId, params.workItemId),
						inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
						sql`${workAttempts.expiresAt}>${startedAt}`,
					),
				)
				.limit(1)
		)[0];
		if (!winner) throw error;
		// Only an authoritative active-slot winner proves this was a lost race.
		await releaseLosingReservations();
		throw new WorkFactoryError(
			"NOT_READY",
			"Attempt lost the active-slot race",
		);
	}
	if (!attempt) {
		await releaseLosingReservations();
		if (params.metadata?.lane === true)
			await assertLaneHasNoSettledResult(db, params);
		throw new WorkFactoryError(
			"NOT_READY",
			"Attempt does not match the current admission specification",
		);
	}
	return {
		workItem: requireScopedWorkItem(updatedWork, params.workItemId),
		attempt,
		resumed: false,
	};
}
