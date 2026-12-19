import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkAttemptRepositoryLifecycle } from "@tedix/api-contract/schemas/work-attempts";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import {
	WorkRunBlockSchema,
	type WorkRunBlock,
} from "@tedix/api-contract/schemas/work-run-block";
import { validateTaskReturnedValue } from "@tedix/api-contract/utils/task-contract-terms";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	sqliteIndexHint,
} from "../../core-store/dialect";
import {
	announceCommittedWorkItemChange,
	noteWorkItemChange,
} from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	workAdmissions as d1WorkAdmissions,
	workBudgetReservations as d1WorkBudgetReservations,
	workInteractions as d1WorkInteractions,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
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
import { getRunnerChecks } from "../runner-policy";
import {
	getAuthoritativeWorkItemAttempt,
	sameSessionWorkEdits,
} from "./attempt-authority";
import { budgetSettlementValues } from "./attempt-expiry";
import { workAttemptFailureReason } from "./attempt-failure";
import { buildAttemptOutcomeInsert } from "./attempt-outcome-insert";
import { getWorkAttemptRepositoryAdmission } from "./attempt-repository";
import {
	applySettlementRunnerMetrics,
	buildWorkAttemptSettlementMetadata,
} from "./attempt-settlement-metadata";
import { reviewVerdictOf } from "./check-statements";
import { childReportStatements } from "./child-delegation-report";
import { retireDecisionReviews } from "./decision-review-retirement";
import {
	ACTIVE_ATTEMPT_STATES,
	getScopedWorkItem,
	WorkFactoryError,
	type WorkActor,
	type WorkExecutor,
} from "./factory-state";
import { buildHandInStatements } from "./hand-in-statements";
import { unacknowledgedOwnerUpdates } from "./owner-updates";
import { completeWorkWaitingOnUnrequiredChecks } from "./production-verification-closeout";
import { chooseHandInReview } from "./review-level";
import { buildWorkRunBlockStatements } from "./run-block-statements";
import { getAdmittedTaskContractSnapshot } from "./task-contract";
import {
	assertWorkReviewPolicyChange,
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "./work-review-policy";
import { buildWorkCostAlertComment } from "./work-cost-alerts";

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
		const { resolvedCostMicros, actualCostMicros } =
			await applySettlementRunnerMetrics(
				db,
				params,
				prior,
				settledAt,
				settlementMetadata,
			);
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
						? sql`${sqliteIndexHint(db, workResourceReservations.orgId)} = ${params.orgId}`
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
						? sql`${sqliteIndexHint(db, workBudgetReservations.orgId)} = ${params.orgId}`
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
