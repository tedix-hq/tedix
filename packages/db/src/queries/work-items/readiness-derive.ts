import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { findSpentCreditBudget } from "./budgets";
import { evaluateWorkDeferralWait, workDeferralChangedAt } from "./deferral";
import type { WorkItemReadinessResult } from "./readiness";
import type {
	ReadinessCapacity,
	ReadinessParams,
} from "./readiness-capacities";
import { evaluateWorkItemReadiness } from "./readiness-evaluate";
import {
	awaitedReviewStep,
	currentReviewExecutor,
	readinessInheritedAuthority,
} from "./readiness-review";
import { ensureWorkRiskApproval } from "./risk-approvals";
import { workRunnerOwnerIds } from "./runner-owners";
import { readinessSharedRunLimit } from "./shared-run-limit";
import { taskContractRefusal } from "./task-contract";

export async function deriveReadinessFromCapacity(
	db: DbQueryClient,
	params: ReadinessParams,
	capacity: ReadinessCapacity,
	derivedAt: string,
): Promise<WorkItemReadinessResult> {
	const item = capacity.item;
	const runnerOwnerIds =
		capacity.approvalReceipts.some((row) => row.deciderType === "user") ||
		capacity.riskApprovals.some(
			(row) => row.approverType === "user" && row.status === "approved",
		)
			? await workRunnerOwnerIds(db, item, derivedAt)
			: [];
	const riskApprovalChanged = await ensureWorkRiskApproval(
		db,
		item,
		derivedAt,
		{
			...capacity,
			runnerOwnerIds,
		},
	);
	const spentCreditBudget = capacity.hasSpentCreditBudget
		? await findSpentCreditBudget(db, {
				orgId: params.orgId,
				workItemId: params.workItemId,
			})
		: null;
	return evaluateWorkItemReadiness({
		approvalPolicy: capacity.approvalPolicy,
		runBlockWait: capacity.runBlockWait,
		checkRequestTarget: capacity.checkRequestTarget,
		reassignmentWait: capacity.reassignmentWait,
		deferralWait:
			capacity.runBlockWait ??
			capacity.laneRetryWait ??
			(await evaluateWorkDeferralWait(
				item,
				derivedAt,
				capacity.history,
				async () => {
					// Risk approval creation can itself wake a deferred run after the batch.
					if (
						riskApprovalChanged &&
						item.disposition === "accepted" &&
						(item.riskLevel === "critical" ||
							(item.riskLevel === "high" && !capacity.ownerDelegated))
					) {
						const [change] = await db
							.select({
								at: workDeferralChangedAt(db, item).as("deferral_change_at"),
							})
							.from(sql`(SELECT 1) AS deferral_change`);
						return change?.at ?? "";
					}
					return capacity.changedAt ?? "";
				},
			)),
		item,
		checkDepthBlocked: capacity.checkDepthBlocked,
		humanWait: Boolean(capacity.humanWait),
		ownerDelegated: capacity.ownerDelegated,
		attemptLimitAvailable: capacity.attemptLimitAvailable,
		runLimit: await readinessSharedRunLimit(
			db,
			item,
			capacity.hasDelegatedWork,
			derivedAt,
		),
		latestTaskFailureId: capacity.latestTaskFailureId,
		unverifiedLandingAttemptId: capacity.unverifiedLandingAttemptId,
		settledResult: !capacity.settledResultFree,
		inheritedAuthority: await readinessInheritedAuthority(db, item, derivedAt),
		contractRefusal: await taskContractRefusal(db, item, derivedAt),
		derivedAt,
		activeAttemptId: capacity.activeAttemptId ?? undefined,
		reviewExecutorId: await currentReviewExecutor(db, item, derivedAt),
		reviewStep: await awaitedReviewStep(db, item, derivedAt),
		blockingDependencyId: capacity.blockingDependencyId ?? undefined,
		waitsForChildren: capacity.waitsForChildren,
		hasResourceRequirement: Boolean(capacity.hasResourceRequirement),
		hasBudgetEnvelope: Boolean(capacity.hasBudgetEnvelope),
		availableCapabilities: params.availableCapabilities,
		approvalReceipts: capacity.approvalReceipts,
		runnerOwnerIds,
		budgetAdmissible: params.budgetAdmissible,
		spentCreditBudget,
		resourcesAvailable: params.resourcesAvailable,
	});
}
