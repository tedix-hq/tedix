import {
	budgetSettlementValues,
	buildAttemptExpiryStatements,
	priceTimedOutAttempt,
	selectTimedOutAttempt,
	type RunnerSamplePricer,
} from "@tedix/db/queries/work-items/attempt-expiry";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import { placementReleaseStatements } from "./idle-reassignment";
import { PAUSED_ATTEMPT_RUNTIME_STATE } from "./attempt-pause";
import { buildWorkRunBlockStatements, workRunBlockWait } from "./run-block";
import { workUndatedDeferralWait } from "./deferral";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { workWaitsForChildren } from "./dependency-readiness";
import { unacknowledgedOwnerUpdates } from "./owner-updates";
import {
	laneDispatchHasNoSettledResult,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { getAdmittedTaskContractSnapshot } from "./task-contract";
import { validateTaskReturnedValue } from "@tedix/api-contract/utils/task-contract-terms";
import {
	workDelegationAncestors,
	rootAttemptBudgetAvailable,
	childReportStatements,
} from "./child-delegation";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	WorkRunBlockSchema,
	type WorkRunBlock,
} from "@tedix/api-contract/schemas/work-run-block";
import {
	WorkAttemptRepositorySchema,
	type WorkAttemptRepositoryLifecycle,
} from "@tedix/api-contract/schemas/work-attempts";
import { type WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-items";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import { getRunnerChecks } from "../runner-policy";
import { workAttemptFailureReason } from "./attempt-failure";
import {
	buildAttemptOutcomeInsert,
	buildMarkAttemptOutcomesReworked,
} from "./attempt-outcome-insert";
import { buildWorkCostAlertComment } from "./work-cost-queries";
import { buildHandInStatements, isReviewExcludedSession } from "./hand-in";
import {
	assertWorkReviewPolicyChange,
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import { reviewVerdictOf } from "@tedix/db/queries/work-items/check-statements";
import { retireDecisionReviews } from "./decision-review-retirement";
import { chooseHandInReview } from "./review-level";
import { completeWorkWaitingOnUnrequiredChecks } from "./production-verification";
import {
	rethrowWorkAdmissionWriteError,
	type PreparedWorkAdmission,
} from "./admission-record";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
	type WorkAttemptRuntimeState,
	type WorkItem,
	workAttemptMessages as d1WorkAttemptMessages,
	workAttemptSteps as d1WorkAttemptSteps,
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import {
	workAdmissions as d1WorkAdmissions,
	workBudgetReservations as d1WorkBudgetReservations,
	workInteractions as d1WorkInteractions,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
import {
	ACTIVE_ATTEMPT_STATES,
	getScopedWorkItem,
	requireScopedWorkItem,
	selectScopedWorkItem,
	WorkFactoryError,
	type WorkActor,
	type WorkExecutor,
} from "./factory-state";
import {
	announceCommittedWorkItemChange,
	noteWorkItemChange,
} from "../../core-store/work-change";

async function findAuthoritativeWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId?: string;
		executor?: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		at?: string;
	},
) {
	const at = params.at ?? new Date().toISOString();
	const workAttempts = coreTable(db, d1WorkAttempts);
	return (
		await db
			.select()
			.from(workAttempts)
			.where(
				and(
					params.attemptId === undefined
						? undefined
						: eq(workAttempts.id, params.attemptId),
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					params.executor
						? eq(workAttempts.executorType, params.executor.type)
						: undefined,
					params.executor
						? eq(workAttempts.executorId, params.executor.id)
						: undefined,
					params.sessionId
						? eq(workAttempts.executorSessionId, params.sessionId)
						: undefined,
					params.externalSessionKey
						? eq(workAttempts.externalSessionKey, params.externalSessionKey)
						: undefined,
					inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
					sql`${workAttempts.expiresAt} > ${at}`,
					sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
				),
			)
			.limit(1)
	)[0];
}

export async function hasAuthoritativeExternalWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		executorId: string;
		sessionId: string;
		externalSessionKey: string;
	},
): Promise<boolean> {
	if (!params.executorId || !params.sessionId || !params.externalSessionKey)
		return false;
	return Boolean(
		await findAuthoritativeWorkItemAttempt(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			executor: { type: "external_agent", id: params.executorId },
			sessionId: params.sessionId,
			externalSessionKey: params.externalSessionKey,
		}),
	);
}

export async function getAuthoritativeWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor?: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		at?: string;
	},
): Promise<WorkAttempt> {
	const attempt = params.attemptId
		? await findAuthoritativeWorkItemAttempt(db, params)
		: undefined;
	if (!attempt)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);
	if (
		attempt.executorType === "external_agent" &&
		(!params.externalSessionKey ||
			params.externalSessionKey !== attempt.externalSessionKey)
	) {
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			"External attempt session fence does not match",
		);
	}
	return attempt;
}

function sameSessionWorkEdits(
	db: DbQueryClient,
	attempt: WorkAttempt,
	fromVersion: number,
	toVersion: number,
) {
	const version = jsonRead(
		db,
		sql`edit.payload`,
		["workItemVersion"],
		"number",
	);
	return sql<boolean>`(${attempt.executorType === "external_agent"}
		AND ${attempt.executorSessionId !== null}
		AND ${attempt.metadata.dispatchVersion === fromVersion}
		AND ${toVersion > fromVersion}
		AND (SELECT count(DISTINCT ${version}) FROM work_events edit
			WHERE edit.org_id = ${attempt.orgId} AND edit.work_item_id = ${attempt.workItemId}
			AND edit.event_type = 'work.specification_updated'
			AND edit.actor_type = 'external_agent' AND edit.actor_id = ${attempt.executorId}
			AND edit.actor_session_id = ${attempt.executorSessionId}
			AND ${version} > ${fromVersion} AND ${version} <= ${toVersion}
		) = ${toVersion - fromVersion})`;
}

export async function attemptSessionEditedWork(
	db: DbQueryClient,
	attempt: WorkAttempt,
	fromVersion: number,
	toVersion: number,
) {
	const [row] = await db
		.select({
			owned: sameSessionWorkEdits(db, attempt, fromVersion, toVersion).as(
				"owned",
			),
		})
		.from(sql`(SELECT 1) AS revision_fence`);
	return Boolean(row?.owned);
}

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

/** Live states a heartbeat extends; a paused Attempt waits for resume. */
const HEARTBEAT_ATTEMPT_STATES = ACTIVE_ATTEMPT_STATES.filter(
	(state) => state !== PAUSED_ATTEMPT_RUNTIME_STATE,
);

async function pausedAttemptExists(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; attemptId: string },
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [row] = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.id, p.attemptId),
				eq(workAttempts.orgId, p.orgId),
				eq(workAttempts.workItemId, p.workItemId),
				eq(workAttempts.runtimeState, PAUSED_ATTEMPT_RUNTIME_STATE),
			),
		)
		.limit(1);
	return Boolean(row);
}

export async function heartbeatWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		heartbeatAt?: string;
		leaseTtlMs: number;
		runnerSample?: WorkAttemptRunnerSample;
		/** Spend committed so far by this Attempt, in micros; replaces the running total. */
		costMicros?: number;
	},
): Promise<WorkAttempt> {
	const heartbeatAt = params.heartbeatAt ?? new Date().toISOString();
	if (
		!Number.isFinite(params.leaseTtlMs) ||
		params.leaseTtlMs < 1_000 ||
		params.leaseTtlMs > 3_600_000
	) {
		throw new WorkFactoryError(
			"NOT_READY",
			"leaseTtlMs must be between 1000 and 3600000",
		);
	}
	const requestedExpiry = new Date(
		Date.parse(heartbeatAt) + params.leaseTtlMs,
	).toISOString();
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const expiresAt = sql<string>`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${requestedExpiry}, coalesce(${jsonRead(db, workAttempts.metadata, ["taskContract", "deadline"])}, ${requestedExpiry}))`;
	const sample = params.runnerSample;
	const sampledMetadata = sample
		? jsonWrite(db, workAttempts.metadata, ["runnerMetrics"], {
				...sample,
				tokensIn: sample.usage?.input ?? null,
				tokensOut: sample.usage?.output ?? null,
				cachedTokens: sample.usage?.cached ?? null,
				reasoningTokens: sample.usage?.reasoning ?? null,
			})
		: undefined;
	const heartbeatMutation = db
		.update(workAttempts)
		.set({
			heartbeatAt,
			expiresAt,
			version: sql`${workAttempts.version} + 1`,
			...(sampledMetadata && {
				// A resumed runner may report its model before it recovers usage.
				metadata: sample?.usage
					? sampledMetadata
					: sql`CASE WHEN ${jsonType(db, workAttempts.metadata, ["runnerMetrics", "usage"])} = 'object'
						THEN ${workAttempts.metadata} ELSE ${sampledMetadata} END`,
			}),
		})
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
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
				inArray(workAttempts.runtimeState, HEARTBEAT_ATTEMPT_STATES),
				sql`${workAttempts.heartbeatAt} <= ${heartbeatAt}`,
				sql`${workAttempts.expiresAt} > ${heartbeatAt}`,
				sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
			),
		)
		.returning();
	// Tenant and Work scope are fenced here; reservation admission FKs preserve
	// that scope without an outer org_id predicate competing with admission indexes.
	const heartbeatAdmission = db
		.select({ admissionId: workAttempts.admissionId })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.heartbeatAt, heartbeatAt),
				eq(workAttempts.expiresAt, expiresAt),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, HEARTBEAT_ATTEMPT_STATES),
				sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
			),
		);
	const extendResources = db
		.update(workResourceReservations)
		.set({
			expiresAt: sql`(SELECT expires_at FROM work_attempts WHERE id=${params.attemptId})`,
			version: sql`${workResourceReservations.version} + 1`,
		})
		.where(
			and(
				eq(workResourceReservations.state, "active"),
				eq(workResourceReservations.admissionId, heartbeatAdmission),
			),
		);
	const extendBudgets = db
		.update(workBudgetReservations)
		.set({
			expiresAt: sql`(SELECT expires_at FROM work_attempts WHERE id=${params.attemptId})`,
			...(params.costMicros === undefined
				? {}
				: {
						consumedMicros: sql`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${Math.max(0, Math.trunc(params.costMicros))}, ${workBudgetReservations.amountMicros})`,
					}),
			version: sql`${workBudgetReservations.version} + 1`,
		})
		.where(
			and(
				eq(workBudgetReservations.state, "active"),
				eq(workBudgetReservations.admissionId, heartbeatAdmission),
			),
		);
	const [heartbeatRows] = await db.batch([
		heartbeatMutation,
		extendResources,
		extendBudgets,
	]);
	const attempt = heartbeatRows[0];
	if (!attempt && (await pausedAttemptExists(db, params)))
		throw new WorkFactoryError(
			"ATTEMPT_PAUSED",
			`Attempt ${params.attemptId} is paused. Stop the agent, keep its checkout and session, and resume the Attempt before heartbeating again.`,
		);
	if (!attempt)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);
	return attempt;
}

/**
 * A run's wait must name a request on the Work it waits for. Only an answer to
 * such a request resumes the Work; 24b94c31 waited on its parent's request and
 * was dispatched again on every pass without counting toward its limit.
 */
async function assertLaneWaitOnThisWork(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		metadata?: Record<string, JsonValue>;
	},
) {
	const result = params.metadata?.laneResult;
	if (
		!result ||
		typeof result !== "object" ||
		Array.isArray(result) ||
		result.outcome !== "waiting_on_user" ||
		typeof result.interactionId !== "string"
	)
		return;
	const workInteractions = coreTable(db, d1WorkInteractions);
	const [request] = await db
		.select({ workItemId: workInteractions.workItemId })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, params.orgId),
				eq(workInteractions.id, result.interactionId),
			),
		)
		.limit(1);
	if (request?.workItemId === params.workItemId) return;
	throw new WorkFactoryError(
		"NOT_READY",
		`${
			!request
				? `Interaction ${result.interactionId} does not exist in this organization`
				: `Interaction ${result.interactionId} belongs to ${request.workItemId ? `Work ${request.workItemId}` : "no Work"}, not Work ${params.workItemId}`
		}, so an answer there cannot resume this Work. Wait only on a request created on this Work, or return blocked.`,
	);
}

/** Same-Attempt heartbeats racing a settle; each retry re-checks every fence. */
const SETTLE_VERSION_RETRIES = 3;

export async function settleWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		outcome: WorkAttemptOutcome;
		reviewPolicy?: WorkItemReviewPolicy;
		summary?: string;
		metadata?: Record<string, JsonValue>;
		repositoryLifecycle?: WorkAttemptRepositoryLifecycle;
		completion?: { actor: WorkActor; expectedWorkItemVersion: number };
		/** Spend committed by this Attempt, in micros; replaces any running total. */
		costMicros?: number;
		settledAt?: string;
	},
): Promise<{
	workItem: WorkItem;
	attempt: WorkAttempt;
}> {
	const settledAt = params.settledAt ?? new Date().toISOString();
	noteWorkItemChange(params.orgId, params.workItemId);
	if (params.outcome === "waiting_on_user")
		await assertLaneWaitOnThisWork(db, params);
	if (
		params.outcome === "succeeded" ||
		params.outcome === "landed_unverified"
	) {
		// A check returns a verdict, never landed_unverified or commits. A
		// finished run with no verdict is a failed run, not a review result.
		const reviewed = await getScopedWorkItem(
			db,
			params.orgId,
			params.workItemId,
		);
		if (
			reviewed.metadata?.reviewStep === "check" &&
			!reviewVerdictOf(
				params.metadata?.laneResult,
				reviewed.metadata?.reviewVersion,
			)
		)
			params = {
				...params,
				outcome: "failed",
				summary: `${
					reviewVerdictOf(params.metadata?.laneResult)
						? `A verdict covers only the version its check was opened for (${String(reviewed.metadata?.reviewVersion)}); this one named another version.`
						: `A check must return a verdict (pass, fail or cannot_judge); it returned a ${params.outcome} run result.`
				} No verdict was recorded.${params.summary ? `\n\n${params.summary}` : ""}`,
			};
	}
	const completion = params.completion;
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const workEvents = coreTable(db, d1WorkEvents);
	const workAttemptSteps = coreTable(db, d1WorkAttemptSteps);
	const workAttemptMessages = coreTable(db, d1WorkAttemptMessages);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	if (completion && params.outcome !== "succeeded")
		throw new WorkFactoryError(
			"NOT_READY",
			"Closeout requires a succeeded Attempt",
		);
	const completionFence = completion
		? and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.id, params.workItemId),
				eq(workItems.version, completion.expectedWorkItemVersion),
				eq(workItems.disposition, "accepted"),
			)
		: undefined;
	const failureReason =
		params.outcome === "failed" || params.outcome === "rejected"
			? workAttemptFailureReason(params.summary, params.metadata)
			: undefined;
	const summary = failureReason
		? `Failed: ${failureReason}${params.summary?.trim() ? `\n\n${params.summary}` : ""}`.slice(
				0,
				10_000,
			)
		: params.summary;
	// A heartbeat from this same Attempt bumps its version without changing who
	// owns it. If one lands between the read and the write, re-check ownership
	// and retry instead of refusing a valid settle; anything that really changed
	// the fences (another executor or session, an ended state, an expired lease)
	// still fails in getAuthoritativeWorkItemAttempt.
	for (let tries = 0; ; tries++) {
		const prior = await getAuthoritativeWorkItemAttempt(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			attemptId: params.attemptId,
			executor: params.executor,
			sessionId: params.sessionId,
			externalSessionKey: params.externalSessionKey,
			at: settledAt,
		});
		if (params.outcome === "succeeded" && prior.metadata.taskContract) {
			const snapshot = await getAdmittedTaskContractSnapshot(db, prior);
			if (!snapshot)
				throw new WorkFactoryError(
					"NOT_READY",
					"Admitted task contract is missing",
				);
			// The renewed deadline still applies; the ended parent's empty
			// allocation does not govern the owner's new run or its result.
			if (!snapshot.adoptedEmptyAllocation) {
				const contract = snapshot.terms;
				try {
					validateTaskReturnedValue(contract, params.metadata?.taskResult);
				} catch (error) {
					throw new WorkFactoryError(
						"NOT_READY",
						error instanceof Error ? error.message : "Invalid task result",
					);
				}
				if ((params.costMicros ?? 0) > contract.budget.maxCostUsd * 1_000_000)
					throw new WorkFactoryError(
						"NOT_READY",
						"Task settlement exceeds budget",
					);
			}
		}
		const runtimeState: WorkAttemptRuntimeState =
			params.outcome === "succeeded" ||
			params.outcome === "landed_unverified" ||
			params.outcome === "waiting_on_user"
				? "finished"
				: params.outcome === "rejected"
					? "failed"
					: params.outcome;
		const settlementMetadata = buildWorkAttemptSettlementMetadata({
			priorMetadata: prior.metadata,
			metadata: failureReason
				? { ...params.metadata, failureReason }
				: params.metadata,
			repositoryLifecycle: params.repositoryLifecycle,
			attemptId: params.attemptId,
			workItemId: params.workItemId,
		});
		const [history] = await db
			.select({
				firstAdmittedAt: sql<string>`min(${workAttempts.startedAt})`,
				admissionCount: sql<number>`count(*)`,
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
				),
			);
		const suppliedMetrics =
			settlementMetadata.runnerMetrics &&
			typeof settlementMetadata.runnerMetrics === "object" &&
			!Array.isArray(settlementMetadata.runnerMetrics)
				? settlementMetadata.runnerMetrics
				: {};
		const rawTelemetry =
			settlementMetadata.runnerTelemetry &&
			typeof settlementMetadata.runnerTelemetry === "object" &&
			!Array.isArray(settlementMetadata.runnerTelemetry)
				? settlementMetadata.runnerTelemetry
				: {};
		// Expired closeout can arrive without terminal telemetry. Keep the last
		// sample admitted under the live lease in that case.
		const lastSample =
			params.outcome === "expired" &&
			prior.metadata.runnerMetrics &&
			typeof prior.metadata.runnerMetrics === "object" &&
			!Array.isArray(prior.metadata.runnerMetrics)
				? prior.metadata.runnerMetrics
				: null;
		const resolvedUsage =
			suppliedMetrics.usage ??
			settlementMetadata.usage ??
			rawTelemetry.usage ??
			lastSample?.usage ??
			null;
		const usageRecord =
			resolvedUsage &&
			typeof resolvedUsage === "object" &&
			!Array.isArray(resolvedUsage)
				? resolvedUsage
				: null;
		const sampleCacheWrite = Array.isArray(rawTelemetry.usageSamples)
			? rawTelemetry.usageSamples.reduce<number>(
					(sum, sample) =>
						sum +
						(sample &&
						typeof sample === "object" &&
						!Array.isArray(sample) &&
						typeof sample.cacheWrite === "number" &&
						Number.isFinite(sample.cacheWrite) &&
						sample.cacheWrite >= 0
							? Math.trunc(sample.cacheWrite)
							: 0),
					0,
				)
			: null;
		const resolvedTools =
			suppliedMetrics.tools &&
			typeof suppliedMetrics.tools === "object" &&
			!Array.isArray(suppliedMetrics.tools)
				? suppliedMetrics.tools
				: rawTelemetry.tools &&
					  typeof rawTelemetry.tools === "object" &&
					  !Array.isArray(rawTelemetry.tools)
					? rawTelemetry.tools
					: null;
		const routing =
			settlementMetadata.routing &&
			typeof settlementMetadata.routing === "object" &&
			!Array.isArray(settlementMetadata.routing)
				? settlementMetadata.routing
				: {};
		const resolvedHarness =
			typeof suppliedMetrics.harness === "string" && suppliedMetrics.harness
				? suppliedMetrics.harness
				: typeof rawTelemetry.executor === "string" && rawTelemetry.executor
					? rawTelemetry.executor
					: typeof routing.executor === "string" && routing.executor
						? routing.executor
						: null;
		const resolvedTool =
			typeof routing.executor === "string" && routing.executor
				? routing.executor
				: typeof rawTelemetry.executor === "string" && rawTelemetry.executor
					? rawTelemetry.executor
					: (resolvedHarness ?? prior.executorType);
		settlementMetadata.runnerMetrics = {
			harness: resolvedHarness,
			tool: resolvedTool,
			modelVersion: null,
			effort: null,
			estimatedCostUsd: null,
			costBasis: "unknown",
			changes: null,
			...suppliedMetrics,
			modelId: suppliedMetrics.modelId ?? lastSample?.modelId ?? null,
			usage: resolvedUsage,
			tokensIn:
				typeof suppliedMetrics.tokensIn === "number"
					? suppliedMetrics.tokensIn
					: typeof usageRecord?.input === "number"
						? usageRecord.input
						: null,
			tokensOut:
				typeof suppliedMetrics.tokensOut === "number"
					? suppliedMetrics.tokensOut
					: typeof usageRecord?.output === "number"
						? usageRecord.output
						: null,
			cachedTokens:
				typeof suppliedMetrics.cachedTokens === "number"
					? suppliedMetrics.cachedTokens
					: typeof usageRecord?.cached === "number"
						? usageRecord.cached
						: null,
			reasoningTokens:
				typeof suppliedMetrics.reasoningTokens === "number"
					? suppliedMetrics.reasoningTokens
					: typeof usageRecord?.reasoning === "number"
						? usageRecord.reasoning
						: null,
			cacheWriteTokens:
				typeof suppliedMetrics.cacheWriteTokens === "number"
					? suppliedMetrics.cacheWriteTokens
					: typeof usageRecord?.cacheWrite === "number"
						? usageRecord.cacheWrite
						: (sampleCacheWrite ?? (usageRecord ? 0 : null)),
			tools: resolvedTools,
			executorType: prior.executorType,
			executorId: prior.executorId,
			firstAdmittedAt: history!.firstAdmittedAt,
			admissionCount: Number(history!.admissionCount),
			wallTimeMs: Math.max(
				0,
				Date.parse(settledAt) - Date.parse(history!.firstAdmittedAt),
			),
		};
		const estimatedCostUsd = settlementMetadata.runnerMetrics.estimatedCostUsd;
		const runnerCostMicros = settlementMetadata.runnerCostMicros;
		const resolvedCostMicros =
			params.costMicros !== undefined && params.costMicros !== null
				? Math.max(0, Math.round(params.costMicros))
				: typeof estimatedCostUsd === "number" &&
					  Number.isFinite(estimatedCostUsd) &&
					  estimatedCostUsd >= 0
					? Math.round(estimatedCostUsd * 1_000_000)
					: typeof runnerCostMicros === "number" &&
						  Number.isFinite(runnerCostMicros) &&
						  runnerCostMicros >= 0
						? Math.round(runnerCostMicros)
						: undefined;
		const { costBasis } = settlementMetadata.runnerMetrics;
		const actualCostMicros =
			costBasis === "subscription_share" || costBasis === "metered_rate"
				? typeof runnerCostMicros === "number" &&
					Number.isSafeInteger(runnerCostMicros) &&
					runnerCostMicros >= 0
					? runnerCostMicros
					: (resolvedCostMicros ?? null)
				: null;
		const expectedCostUsd = prior.metadata.expectedCostUsd;
		settlementMetadata.actualCostMicros = actualCostMicros;
		settlementMetadata.costVariance =
			actualCostMicros !== null &&
			typeof expectedCostUsd === "number" &&
			expectedCostUsd > 0
				? actualCostMicros / (expectedCostUsd * 1_000_000)
				: null;
		if (params.costMicros !== undefined && params.costMicros !== null) {
			settlementMetadata.runnerMetrics.reportedCostUsd =
				params.costMicros / 1_000_000;
		}
		const currentWork = await getScopedWorkItem(
			db,
			params.orgId,
			params.workItemId,
		);
		const result = settlementMetadata.laneResult;
		// Runner briefs and results state the outcome as doneLooksLike, or the
		// title when the contract has none; a title-only contract must match.
		const outcomeText =
			currentWork.acceptanceContract?.doneLooksLike ?? currentWork.title;
		const resultMatches =
			result &&
			typeof result === "object" &&
			!Array.isArray(result) &&
			(result.outcome === "completed" ||
				result.outcome === "already_satisfied") &&
			result.workItemId === currentWork.id &&
			result.workVersion === prior.metadata.dispatchVersion &&
			result.contractVersion === currentWork.acceptanceContract?.version &&
			result.outcomeText === outcomeText;
		const editedFence =
			completion &&
			resultMatches &&
			typeof prior.metadata.dispatchVersion === "number"
				? and(
						eq(workAdmissions.workItemVersion, prior.metadata.dispatchVersion),
						sameSessionWorkEdits(
							db,
							prior,
							prior.metadata.dispatchVersion,
							completion.expectedWorkItemVersion,
						),
					)
				: undefined;
		settlementMetadata.workLabels = {
			complexity: currentWork.metadata?.complexity ?? null,
			risk: currentWork.metadata?.routingRisk ?? null,
			reason: currentWork.metadata?.labelReason ?? null,
			priority: currentWork.priority,
		};
		const requiresOwnerAcknowledgment =
			params.executor.type !== "human" &&
			["succeeded", "landed_unverified", "cancelled"].includes(params.outcome);
		const pendingOwnerUpdate =
			requiresOwnerAcknowledgment && currentWork.metadata?.ownerUpdateRevision
				? unacknowledgedOwnerUpdates(db, params)
				: undefined;
		if (pendingOwnerUpdate) {
			const [pending] = await db
				.select({ id: workItems.id })
				.from(workItems)
				.where(
					and(
						eq(workItems.id, params.workItemId),
						eq(workItems.orgId, params.orgId),
						pendingOwnerUpdate,
					),
				)
				.limit(1);
			if (pending)
				throw new WorkFactoryError(
					"NOT_READY",
					"Read the current Work context and explicitly acknowledge its owner-update Interactions before closeout. Delivery is not acknowledgment; continued execution needs separate evidence.",
				);
		}
		if (params.reviewPolicy) {
			if (
				params.outcome !== "succeeded" &&
				params.outcome !== "landed_unverified"
			)
				throw new WorkFactoryError(
					"NOT_READY",
					"Review policy can be raised with a successful hand-in",
				);
			assertWorkReviewPolicyChange(currentWork, params.reviewPolicy, {
				type: prior.executorType === "human" ? "user" : prior.executorType,
			});
		}
		const handsIn =
			(params.outcome === "succeeded" ||
				params.outcome === "landed_unverified") &&
			!currentWork.handedInAt &&
			!currentWork.reviewOfWorkItemId &&
			currentWork.metadata?.reviewStep !== "check" &&
			currentWork.disposition === "accepted";
		const checks = await getRunnerChecks(db, params.orgId);
		const review = handsIn
			? await chooseHandInReview(db, {
					item: currentWork,
					checks,
					attempt: prior,
					outcome: params.outcome,
					requested: params.reviewPolicy,
					laneResult: settlementMetadata.laneResult,
				})
			: undefined;
		const handInItem = {
			...currentWork,
			reviewPolicy:
				review?.policy ?? params.reviewPolicy ?? currentWork.reviewPolicy,
		};
		const ownerCompletionAuthorized = completion?.actor.type === "user";
		const closesWork =
			completion &&
			(ownerCompletionAuthorized ||
				!ownerOnlyCompletionProblem(currentWork, checks)) &&
			workReviewPolicy(handInItem) === "none";
		const { statements: handIn, passParent } = await buildHandInStatements(db, {
			item: handInItem,
			// The check brief and result version read what this settlement reports.
			attempt: { ...prior, metadata: settlementMetadata },
			outcome: params.outcome,
			at: settledAt,
			summary: params.summary ?? summary,
			review,
			checks,
			ownerCompletionAuthorized,
			laneResult: settlementMetadata.laneResult,
			winner: sql`EXISTS (
				SELECT 1 FROM work_attempts
				WHERE id = ${params.attemptId} AND version = ${prior.version + 1}
					AND finished_at = ${settledAt} AND outcome = ${params.outcome}
			)`,
		});
		const settleEventId = crypto.randomUUID();
		const declaresBlock =
			result &&
			typeof result === "object" &&
			!Array.isArray(result) &&
			result.outcome === "blocked";
		if (declaresBlock) {
			const admission = await getWorkAttemptRepositoryAdmission(db, prior);
			if (
				params.outcome !== "cancelled" ||
				prior.metadata.lane !== true ||
				admission?.workItemVersion !== currentWork.version ||
				admission.admissionSpecRevision !== currentWork.admissionSpecRevision ||
				result.workItemId !== currentWork.id ||
				result.workVersion !== currentWork.version ||
				result.contractVersion !== currentWork.acceptanceContract?.version ||
				result.outcomeText !== outcomeText
			)
				throw new WorkFactoryError(
					"NOT_READY",
					"Run blocker does not match the admitted Work contract",
				);
		}
		const activeBlock = currentWork.metadata?.runBlock;
		const failedApproval =
			(params.outcome === "failed" || params.outcome === "rejected") &&
			activeBlock &&
			typeof activeBlock === "object" &&
			!Array.isArray(activeBlock) &&
			activeBlock.kind === "approval" &&
			activeBlock.version === currentWork.version &&
			typeof activeBlock.startedAt === "string" &&
			activeBlock.startedAt < prior.startedAt
				? { kind: "approval", proposalId: activeBlock.proposalId }
				: undefined;
		let block: WorkRunBlock | undefined;
		if (declaresBlock || failedApproval) {
			const parsed = WorkRunBlockSchema.safeParse(
				declaresBlock ? result.blocked : failedApproval,
			);
			if (!parsed.success)
				throw new WorkFactoryError("NOT_READY", "Invalid typed run blocker");
			block = parsed.data;
			if (declaresBlock && block.kind === "capability")
				settlementMetadata.laneResult = { ...result, blocked: block };
		}
		const runBlock = block
			? await buildWorkRunBlockStatements(db, {
					item: currentWork,
					attempt: prior,
					block,
					settledAt,
					winner: sql`EXISTS (SELECT 1 FROM ${workEvents} winner WHERE winner.id = ${settleEventId})`,
				})
			: [];
		const settleMutation = db
			.update(workAttempts)
			.set({
				runtimeState,
				outcome: params.outcome,
				summary,
				finishedAt: settledAt,
				metadata: closesWork
					? {
							...settlementMetadata,
							closedWorkVersion: completion.expectedWorkItemVersion,
						}
					: settlementMetadata,
				version: sql`${workAttempts.version} + 1`,
			})
			.where(
				and(
					eq(workAttempts.id, params.attemptId),
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					eq(workAttempts.executorType, params.executor.type),
					eq(workAttempts.executorId, params.executor.id),
					eq(workAttempts.version, prior.version),
					pendingOwnerUpdate ? sql`NOT (${pendingOwnerUpdate})` : undefined,
					params.sessionId
						? eq(workAttempts.executorSessionId, params.sessionId)
						: isNull(workAttempts.executorSessionId),
					params.externalSessionKey
						? eq(workAttempts.externalSessionKey, params.externalSessionKey)
						: isNull(workAttempts.externalSessionKey),
					inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
					handIn.length || runBlock.length
						? sql`EXISTS (SELECT 1 FROM ${workItems}
							WHERE id = ${params.workItemId} AND org_id = ${params.orgId}
								AND version = ${currentWork.version}
								AND admission_spec_revision = ${currentWork.admissionSpecRevision})`
						: undefined,
					// Keep the Attempt live so the next iteration can reevaluate
					// the linked parent and its completion permissions.
					passParent
						? sql`EXISTS (SELECT 1 FROM ${workItems}
								WHERE id = ${passParent.id} AND org_id = ${params.orgId}
									AND version = ${passParent.version}
									AND review_work_item_id = ${params.workItemId})`
						: undefined,
					completionFence
						? sql`EXISTS (
							SELECT 1 FROM ${workItems}
							JOIN ${workAdmissions} ON ${workAdmissions.id} = ${workAttempts.admissionId}
								AND ${workAdmissions.orgId} = ${workItems.orgId}
								AND ${workAdmissions.workItemId} = ${workItems.id}
								AND ${or(
									and(
										eq(workAdmissions.workItemVersion, workItems.version),
										eq(
											workAdmissions.admissionSpecRevision,
											workItems.admissionSpecRevision,
										),
									),
									editedFence,
								)}
								AND ${workAdmissions.decision} = 'admitted'
							WHERE ${completionFence}
						)`
						: undefined,
					sql`${workAttempts.expiresAt} > ${settledAt}`,
					sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
				),
			)
			.returning();
		const settleEvent = db.insert(workEvents).select(
			db
				.select({
					id: sql<string>`${settleEventId}`.as("id"),
					orgId: workAttempts.orgId,
					workItemId: workAttempts.workItemId,
					attemptId: workAttempts.id,
					eventType: sql<string>`'attempt.settled'`.as("event_type"),
					actorType: sql<
						"user" | "tedi" | "external_agent"
					>`CASE WHEN ${workAttempts.executorType}='human' THEN 'user' ELSE ${workAttempts.executorType} END`.as(
						"actor_type",
					),
					actorId: workAttempts.executorId,
					actorSessionId: workAttempts.executorSessionId,
					payload: sql<
						Record<string, JsonValue>
					>`${jsonParameter(db, { outcome: params.outcome, summary: summary ?? null })}`.as(
						"payload",
					),
					occurredAt: sql<string>`${settledAt}`.as("occurred_at"),
				})
				.from(workAttempts)
				.where(
					and(
						eq(workAttempts.id, params.attemptId),
						eq(workAttempts.version, prior.version + 1),
						eq(workAttempts.runtimeState, runtimeState),
						// Postgres has no changes(); the version CAS plus the
						// finished-at fence identify this batch's winning write.
						coreStore(db) === "postgres"
							? eq(workAttempts.finishedAt, settledAt)
							: sql`changes() = 1`,
					),
				),
		);
		// As in expiry, seek the admission before checking its winning Attempt.
		const releaseResources = db
			.update(workResourceReservations)
			.set({
				state: "released",
				settledAt,
				version: sql`${workResourceReservations.version} + 1`,
			})
			.where(
				and(
					coreStore(db) === "d1"
						? sql`+${workResourceReservations.orgId} = ${params.orgId}`
						: eq(workResourceReservations.orgId, params.orgId),
					eq(workResourceReservations.workItemId, params.workItemId),
					sql`${workResourceReservations.admissionId} = ${prior.admissionId}`,
					eq(workResourceReservations.state, "active"),
					sql`EXISTS (SELECT 1 FROM work_attempts AS settlement_winner WHERE settlement_winner.id=${params.attemptId} AND settlement_winner.admission_id=${workResourceReservations.admissionId} AND settlement_winner.org_id=${workResourceReservations.orgId} AND settlement_winner.work_item_id=${workResourceReservations.workItemId} AND settlement_winner.version=${prior.version + 1} AND settlement_winner.runtime_state=${runtimeState})`,
				),
			);
		const consumeBudgets = db
			.update(workBudgetReservations)
			.set({
				...budgetSettlementValues(db, {
					committedMicros: resolvedCostMicros,
					alertActualMicros: actualCostMicros,
					fullOnUnknown:
						params.outcome === "succeeded" ||
						params.outcome === "landed_unverified" ||
						params.outcome === "failed" ||
						params.outcome === "rejected",
				}),
				settledAt,
				version: sql`${workBudgetReservations.version} + 1`,
			})
			.where(
				and(
					coreStore(db) === "d1"
						? sql`+${workBudgetReservations.orgId} = ${params.orgId}`
						: eq(workBudgetReservations.orgId, params.orgId),
					eq(workBudgetReservations.workItemId, params.workItemId),
					sql`${workBudgetReservations.admissionId} = ${prior.admissionId}`,
					eq(workBudgetReservations.state, "active"),
					sql`EXISTS (SELECT 1 FROM work_attempts AS settlement_winner WHERE settlement_winner.id=${params.attemptId} AND settlement_winner.admission_id=${workBudgetReservations.admissionId} AND settlement_winner.org_id=${workBudgetReservations.orgId} AND settlement_winner.work_item_id=${workBudgetReservations.workItemId} AND settlement_winner.version=${prior.version + 1} AND settlement_winner.runtime_state=${runtimeState})`,
				),
			);
		const refuseLateFollowUps = db.insert(workAttemptSteps).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("step_id"),
					orgId: workAttempts.orgId,
					workItemId: workAttempts.workItemId,
					attemptId: workAttempts.id,
					seq: sql<number>`(SELECT coalesce(max(step.seq), -1) + 1 FROM work_attempt_steps step WHERE step.attempt_id = ${params.attemptId})`.as(
						"step_seq",
					),
					at: sql<number>`${Date.parse(settledAt)}`.as("step_at"),
					kind: sql<"error">`'error'`.as("step_kind"),
					text: sql<string>`'Follow-up not applied: the run ended before another turn could start.'`.as(
						"step_text",
					),
					choices: sql<null>`NULL`.as("step_choices"),
				})
				.from(workAttempts)
				.where(
					and(
						eq(workAttempts.id, params.attemptId),
						eq(workAttempts.orgId, params.orgId),
						eq(workAttempts.workItemId, params.workItemId),
						eq(workAttempts.version, prior.version + 1),
						eq(workAttempts.finishedAt, settledAt),
						eq(workAttempts.outcome, params.outcome),
						sql`EXISTS (SELECT 1 FROM ${workAttemptMessages} WHERE ${workAttemptMessages.attemptId} = ${workAttempts.id} AND ${workAttemptMessages.orgId} = ${workAttempts.orgId} AND ${workAttemptMessages.workItemId} = ${workAttempts.workItemId} AND ${workAttemptMessages.kind} = 'follow_up' AND ${workAttemptMessages.appliedAt} IS NULL)`,
					),
				),
		);
		const childReports = childReportStatements(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			attemptId: params.attemptId,
			settledVersion: prior.version + 1,
			outcome: params.outcome,
			summary,
			now: settledAt,
		});
		const results = await db.batch([
			// On D1 the event checks that the immediately preceding write won.
			settleMutation,
			settleEvent,
			...runBlock,
			...handIn,
			releaseResources,
			consumeBudgets,
			...(actualCostMicros !== null && actualCostMicros > 0
				? [
						buildWorkCostAlertComment(db, {
							orgId: params.orgId,
							workItemId: params.workItemId,
							attemptId: params.attemptId,
							settleEventId,
							actualCostMicros,
							settledAt,
						}),
					]
				: []),
			...childReports,
			refuseLateFollowUps,
			// The outcome row reads the attempt and budget state settled above.
			buildAttemptOutcomeInsert(db, {
				attemptId: params.attemptId,
				orgId: params.orgId,
				workItemId: params.workItemId,
				version: prior.version + 1,
				runtimeState,
				outcome: params.outcome,
				finishedAt: settledAt,
				costMicros:
					actualCostMicros ??
					(prior.metadata.expectedCostSource === undefined
						? resolvedCostMicros
						: null),
			}),
		]);
		const settledRows = results[0] as Awaited<typeof settleMutation>;
		const childReportMessages = results.at(-3) as
			| Awaited<(typeof childReports)[1]>
			| undefined;
		const report = childReportMessages?.[0];
		if (report)
			announceCommittedWorkItemChange(params.orgId, report.workItemId);
		const attempt = settledRows[0];
		if (attempt) {
			const workItem = await getScopedWorkItem(
				db,
				params.orgId,
				params.workItemId,
			);
			if (workItem.reviewOfWorkItemId)
				announceCommittedWorkItemChange(
					params.orgId,
					workItem.reviewOfWorkItemId,
				);
			if (workItem.reviewWorkItemId)
				announceCommittedWorkItemChange(
					params.orgId,
					workItem.reviewWorkItemId,
				);
			if (workItem.disposition === "completed")
				await retireDecisionReviews(db, {
					orgId: params.orgId,
					workItemId: params.workItemId,
					now: settledAt,
				});
			// A landed Fix of low or medium risk Work completes the original
			// instead of waiting for another Check that policy no longer asks for.
			if (
				workItem.disposition === "completed" &&
				workItem.metadata?.reviewStep === "fix" &&
				workItem.reviewOfWorkItemId
			)
				await completeWorkWaitingOnUnrequiredChecks(db, {
					orgId: params.orgId,
					now: settledAt,
					workItemId: workItem.reviewOfWorkItemId,
				}).catch((error: unknown) =>
					console.warn("[production-verification] fix closeout failed", {
						workItemId: workItem.reviewOfWorkItemId,
						error: error instanceof Error ? error.message : String(error),
					}),
				);

			return { workItem, attempt };
		}
		if (completion) {
			const current = await getScopedWorkItem(
				db,
				params.orgId,
				params.workItemId,
			);
			if (
				current.version !== completion.expectedWorkItemVersion ||
				current.disposition !== "accepted"
			)
				throw new WorkFactoryError(
					"NOT_READY",
					"Work changed before closeout. Read its current revision before retrying.",
				);
		}
		if (tries >= SETTLE_VERSION_RETRIES) {
			if (completion) {
				const admission = await getWorkAttemptRepositoryAdmission(db, prior);
				if (
					!admission ||
					admission.workItemVersion !== completion.expectedWorkItemVersion
				)
					throw new WorkFactoryError(
						"NOT_READY",
						"Closeout requires admission for the current Work revision.",
					);
			}
			throw new WorkFactoryError(
				"STALE_ATTEMPT",
				`Attempt ${params.attemptId} is no longer authoritative`,
			);
		}
	}
}

export function workAttemptCallerMetadata(
	metadata?: Record<string, JsonValue>,
): Record<string, JsonValue> {
	const {
		taskContract: _reservedTaskContract,
		closedWorkVersion: _reservedClosedWorkVersion,
		repositoryCandidate: _reservedCandidate,
		repositoryCandidatePublication: _reservedPublication,
		...callerMetadata
	} = metadata ?? {};
	return callerMetadata;
}

/** Preserve admission provenance while accepting bounded settlement receipts. */
export function buildWorkAttemptSettlementMetadata(params: {
	priorMetadata: Record<string, JsonValue>;
	metadata?: Record<string, JsonValue>;
	repositoryLifecycle?: WorkAttemptRepositoryLifecycle;
	attemptId: string;
	workItemId: string;
}): Record<string, JsonValue> {
	const {
		repository: _ignoredRepository,
		repositoryLifecycle: _ignoredLifecycle,
		expectedCostUsd: _ignoredExpectedCostUsd,
		expectedCostSource: _ignoredExpectedCostSource,
		...callerMetadata
	} = workAttemptCallerMetadata(params.metadata);
	if (params.repositoryLifecycle) {
		const repository = WorkAttemptRepositorySchema.safeParse(
			params.priorMetadata.repository,
		);
		if (
			!repository.success ||
			repository.data.status !== "ready" ||
			repository.data.attemptId !== params.attemptId ||
			repository.data.workItemId !== params.workItemId
		) {
			throw new WorkFactoryError(
				"NOT_READY",
				"Repository lifecycle receipt requires this Attempt's ready Artifacts repository",
			);
		}
	}
	return {
		...params.priorMetadata,
		...callerMetadata,
		...(params.priorMetadata.lane === true ? { lane: true } : {}),
		...(params.repositoryLifecycle
			? { repositoryLifecycle: params.repositoryLifecycle }
			: {}),
	} as Record<string, JsonValue>;
}
