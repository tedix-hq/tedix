import type { CloudPushHandoff } from "@tedix/api-contract/utils/cloud-push";
import {
	lacksLiveProof,
	LIVE_EVIDENCE_FORMAT,
} from "@tedix/api-contract/utils/live-observation";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	TediCommit,
	WorkAttemptRepositoryLifecycle,
} from "@tedix/api-contract/schemas/work-attempts";
import type { WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import { validateTaskReturnedValue } from "@tedix/api-contract/utils/task-contract-terms";
import { and, eq } from "drizzle-orm";
import * as z from "zod";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkAttempt,
	WorkAttemptOutcome,
	WorkAttemptRuntimeState,
} from "../../schema/work-attempts";
import { workAttemptFailureReason } from "./attempt-failure";
import { reviewVerdictOf } from "./check-statements";
import {
	getScopedWorkItem,
	WorkFactoryError,
	type WorkActor,
	type WorkExecutor,
} from "./factory-state";
import { publishReviewResultProblem } from "./publish-review";
import { getAdmittedTaskContractSnapshot } from "./task-contract";

export type SettleWorkItemAttemptParams = {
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
	/** Internal Home transition from a cloud Attempt to the runner queue. */
	cloudPushHandoff?: CloudPushHandoff;
	/** What a runner that publishes for a tedi did with its commits. */
	tediCommit?: TediCommit;
	/** Internal: the cloud publisher put this tedi Attempt's commits on main. */
	cloudPublished?: boolean;
	settledAt?: string;
};

/**
 * A run's wait must name a request on the Work it waits for. Only an answer to
 * such a request resumes the Work; 24b94c31 waited on its parent's request and
 * was dispatched again on every pass without counting toward its limit.
 */
async function assertLaneWaitOnThisWork(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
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

export async function validateSettlementOutcome(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
): Promise<SettleWorkItemAttemptParams> {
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
		const check = reviewed.metadata?.reviewStep === "check";
		const verdict = check
			? reviewVerdictOf(
					params.metadata?.laneResult,
					reviewed.metadata?.reviewVersion,
				)
			: undefined;
		const missingObservation =
			reviewed.metadata?.liveReviewSurface &&
			verdict &&
			lacksLiveProof(verdict);
		if (check && (!verdict || missingObservation))
			params = {
				...params,
				outcome: "failed",
				// An exact retry is matched on the outcome the caller asked for.
				metadata: { ...params.metadata, requestedOutcome: params.outcome },
				summary: `${
					missingObservation
						? `Include coversVersion and live evidence in the Check's required format: ${LIVE_EVIDENCE_FORMAT}.`
						: reviewVerdictOf(params.metadata?.laneResult)
							? `A verdict covers only the version its check was opened for (${String(reviewed.metadata?.reviewVersion)}); this one named another version.`
							: `A check must return a verdict (pass, fail or cannot_judge); it returned a ${params.outcome} run result.`
				} No verdict was recorded.${params.summary ? `\n\n${params.summary}` : ""}`,
			};
		if (reviewed.metadata?.reviewStep === "publish") {
			const problem = publishReviewResultProblem(params.metadata);
			if (problem)
				params = {
					...params,
					outcome: "failed",
					metadata: { ...params.metadata, requestedOutcome: params.outcome },
					summary: `${problem}${params.summary ? `\n\n${params.summary}` : ""}`,
				};
		}
	}
	if (params.completion && params.outcome !== "succeeded")
		throw new WorkFactoryError(
			"NOT_READY",
			"Closeout requires a succeeded Attempt",
		);
	return params;
}

export async function validateSettlementTaskResult(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
	prior: WorkAttempt,
) {
	if (params.outcome !== "succeeded" || !prior.metadata.taskContract) return;
	const snapshot = await getAdmittedTaskContractSnapshot(db, prior);
	if (!snapshot)
		throw new WorkFactoryError(
			"NOT_READY",
			"Admitted task contract is missing",
		);
	// The renewed deadline still applies; the ended parent's empty
	// allocation does not govern the owner's new run or its result.
	if (snapshot.adoptedEmptyAllocation) return;
	const contract = snapshot.terms;
	try {
		validateTaskReturnedValue(contract, params.metadata?.taskResult);
	} catch (error) {
		throw new WorkFactoryError(
			"NOT_READY",
			error instanceof z.ZodError
				? `Task result is missing or invalid. ${z.prettifyError(error)}`
				: error instanceof Error
					? error.message
					: "Invalid task result",
		);
	}
	if ((params.costMicros ?? 0) > contract.budget.maxCostUsd * 1_000_000)
		throw new WorkFactoryError("NOT_READY", "Task settlement exceeds budget");
}

export function projectSettlementState(params: SettleWorkItemAttemptParams) {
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
	const runtimeState: WorkAttemptRuntimeState =
		params.outcome === "succeeded" ||
		params.outcome === "landed_unverified" ||
		params.outcome === "waiting_on_user"
			? "finished"
			: params.outcome === "rejected"
				? "failed"
				: params.outcome;
	return { failureReason, summary, runtimeState };
}
