import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workResourceRequirements as d1WorkResourceRequirements,
} from "../../schema/work-factory";
import { workCaseItems as d1WorkCaseItems } from "../../schema/work-cases";
import { CREDIT_BUDGET_CURRENCY } from "../../schema/work-budget";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	type WorkItem,
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import {
	decodeOrganizationApprovalPolicy,
	selectOrganizationApprovalPolicyRows,
} from "../os-approval-rules";
import {
	WORK_ADMISSION_APPROVAL_ACTION,
	type WorkAdmissionApprovalDecision,
} from "./admission-approval-policy";
import { buildWorkRiskApprovalsStatement } from "./risk-approval-statements";
import {
	laneDispatchHasNoSettledResult,
	laneLatestTaskFailure,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { unstartedOverdueCheckAttempt } from "./attempt-expiry";
import {
	buildWorkDeferralHistoryStatement,
	workDeferralChangedAt,
} from "./deferral";
import {
	dependencyBlocks,
	heldLandingAttemptId,
	workWaitsForChildren,
} from "./dependency-readiness";
import { selectedStoredColumns } from "./factory-state";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { normalizeWorkItemRow } from "./normalization";
import {
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
	ownerWorkDelegation,
} from "./planning-approval";
import type { deriveReadiness } from "./readiness-projection";
import { reassignmentWait } from "./reassignment-wait";
import { workRunBlockWait } from "./run-block-waits";

export type ReadinessParams = Parameters<typeof deriveReadiness>[1];
export interface ReadinessCapacity {
	reassignmentWait: string | null;
	approvalPolicy: OrganizationApprovalPolicy;
	runBlockWait: string | null;
	laneRetryWait: string | null;
	humanWait: boolean;
	item: WorkItem;
	ownerDelegated: boolean;
	attemptLimitAvailable: boolean;
	latestTaskFailureId: string | null;
	unverifiedLandingAttemptId: string | null;
	settledResultFree: boolean;
	blockingDependencyId: string | null;
	waitsForChildren: boolean;
	activeAttemptId: string | null;
	hasResourceRequirement: boolean;
	hasBudgetEnvelope: boolean;
	hasSpentCreditBudget: boolean;
	changedAt: string | null;
	approvalReceipts: WorkAdmissionApprovalDecision[];
	riskApprovals: Awaited<ReturnType<typeof buildWorkRiskApprovalsStatement>>;
	history: Awaited<ReturnType<typeof buildWorkDeferralHistoryStatement>>;
}

/** Read each page's Work and capacity facts together; admission rechecks live facts. */
export async function loadReadinessCapacities(
	db: DbQueryClient,
	params: Omit<ReadinessParams, "workItemId"> & { workItemIds: string[] },
): Promise<(ReadinessCapacity | undefined)[]> {
	const derivedAt = params.derivedAt ?? new Date().toISOString();
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemRelations = coreTable(db, d1WorkItemRelations);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	// Postgres `enabled` is a real boolean; D1 stores it as 1/0.
	const enabledPredicate =
		coreStore(db) === "postgres" ? sql`e.enabled` : sql`e.enabled=1`;
	const results: (ReadinessCapacity | undefined)[] = [];
	for (const ids of chunkForBoundParams(params.workItemIds, 40)) {
		const approvalRows = db.$with("readiness_approvals").as(
			db
				.select({
					workItemId: workApprovalProposals.workItemId,
					workItemVersion: workItems.version,
					authorityKey: workApprovalProposals.authorityKey,
					action: workApprovalProposals.action,
					deciderType: workApprovalDecisions.deciderType,
					deciderId: workApprovalDecisions.deciderId,
					rank: sql<number>`row_number() OVER (PARTITION BY ${workApprovalProposals.workItemId})`.as(
						"approval_rank",
					),
				})
				.from(workApprovalProposals)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workApprovalProposals.orgId),
						eq(workItems.id, workApprovalProposals.workItemId),
						matchesWorkApprovalVersion(db, workItems),
						ownerWorkApprovalIsCurrent(db, workItems, derivedAt),
					),
				)
				.innerJoin(
					workApprovalDecisions,
					and(
						eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
						eq(workApprovalDecisions.decision, "approved"),
						eq(
							workApprovalDecisions.resolvedProposalVersion,
							workApprovalProposals.version,
						),
					),
				)
				.where(
					and(
						eq(workApprovalProposals.orgId, params.orgId),
						anyIds(db, workApprovalProposals.workItemId, ids),
						eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
						eq(workApprovalProposals.status, "approved"),
						sql`${workApprovalProposals.expiresAt}>${derivedAt}`,
					),
				),
		);
		const historyRows = db
			.$with("readiness_history")
			.as(buildWorkDeferralHistoryStatement(db, params.orgId, ids));
		const jsonObject =
			coreStore(db) === "postgres" ? sql`jsonb_build_object` : sql`json_object`;
		const jsonArray =
			coreStore(db) === "postgres" ? sql`jsonb_agg` : sql`json_group_array`;
		const riskApprovals = buildWorkRiskApprovalsStatement(
			db,
			workItems,
			derivedAt,
		).as("readiness_risk_approvals");
		// Postgres aggregates no rows to NULL, and Drizzle skips mapWith for NULL.
		const emptyArray =
			coreStore(db) === "postgres" ? sql`'[]'::jsonb` : sql`'[]'`;
		const rows = await db
			.with(approvalRows, historyRows)
			.select({
				...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
				approvalPolicyRows: selectOrganizationApprovalPolicyRows(
					db,
					params.orgId,
				).as("readiness_policy_rows"),
				riskApprovals: sql<
					ReadinessCapacity["riskApprovals"]
				>`${sql`(SELECT coalesce(${jsonArray}(${jsonObject}('approverType', ${riskApprovals.approverType}, 'approverId', ${riskApprovals.approverId}, 'workItemVersion', ${riskApprovals.workItemVersion}, 'status', ${riskApprovals.status}, 'expiresAt', ${riskApprovals.expiresAt})), ${emptyArray}) FROM ${riskApprovals})`}`
					.mapWith(
						(value): ReadinessCapacity["riskApprovals"] =>
							(typeof value === "string" ? JSON.parse(value) : value) ?? [],
					)
					.as("risk_approval_rows"),
				approvalReceipts: sql<WorkAdmissionApprovalDecision[]>`${sql`(
						SELECT coalesce(${jsonArray}(${jsonObject}(
							'workItemId', ${approvalRows.workItemId},
							'workItemVersion', ${approvalRows.workItemVersion},
							'authorityKey', ${approvalRows.authorityKey},
							'action', ${approvalRows.action},
							'deciderType', ${approvalRows.deciderType},
							'deciderId', ${approvalRows.deciderId}
						)), ${emptyArray}) FROM ${approvalRows}
						WHERE ${approvalRows.workItemId}=${workItems.id} AND ${approvalRows.rank}<=1000
					)`}`
					.mapWith(
						(value) =>
							(typeof value === "string" ? JSON.parse(value) : value) ?? [],
					)
					.as("approval_receipts"),
				history: sql<ReadinessCapacity["history"]>`${sql`(
						SELECT coalesce(${jsonArray}(${jsonObject}(
							'id', h.id, 'workItemId', h.work_item_id, 'rank', h.attempt_history_rank,
							'outcome', h.outcome, 'metadata', h.metadata,
							'startedAt', h.started_at, 'finishedAt', h.finished_at,
							'workItemVersion', h.work_item_version
						)), ${emptyArray}) FROM (SELECT * FROM ${historyRows}
							WHERE ${historyRows.workItemId}=${workItems.id}
							ORDER BY ${historyRows.rank}) h
					)`}`
					.mapWith((value) => {
						const history: ReadinessCapacity["history"] =
							(typeof value === "string" ? JSON.parse(value) : value) ?? [];
						return history.map((attempt) => ({
							...attempt,
							metadata:
								typeof attempt.metadata === "string"
									? JSON.parse(attempt.metadata)
									: attempt.metadata,
						}));
					})
					.as("deferral_history"),
				runBlockWait: workRunBlockWait(db, derivedAt).as("run_block_wait"),
				reassignmentWait: reassignmentWait(db, derivedAt).as(
					"reassignment_wait",
				),
				laneRetryWait: laneRetryBackoff(db, derivedAt).as("lane_retry_wait"),
				latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
				unverifiedLandingAttemptId: heldLandingAttemptId(
					db,
					workItems.orgId,
					workItems.id,
				).as("unverified_landing_attempt_id"),
				settledResultFree: laneDispatchHasNoSettledResult(db).as(
					"settled_result_free",
				),
				changedAt: workDeferralChangedAt(db, workItems).as(
					"deferral_change_at",
				),
				ownerDelegated: ownerWorkDelegation(db, workItems, derivedAt).as(
					"owner_delegated",
				),
				humanWait: workHasUnresolvedHumanInteraction(db, derivedAt).as(
					"human_wait",
				),
				attemptLimitAvailable: workAttemptLimitAvailable(db).as(
					"attempt_limit_available",
				),
				waitsForChildren: workWaitsForChildren(db, workItems).as(
					"waits_for_children",
				),
				blockingDependencyId: sql<string | null>`${sql`(
					SELECT blocker.id FROM ${workItemRelations} relation
					JOIN ${workItems} blocker ON blocker.org_id=${params.orgId} AND blocker.id=relation.from_work_item_id
					WHERE relation.org_id=${params.orgId} AND relation.to_work_item_id=${workItems.id}
						AND relation.relation_type='blocks' AND ${dependencyBlocks(
							db,
							{
								orgId: sql`relation.org_id`,
								fromId: sql`relation.from_work_item_id`,
								toId: sql`relation.to_work_item_id`,
								metadata: sql`relation.metadata`,
							},
							{
								disposition: sql`blocker.disposition`,
								handedInAt: sql`blocker.handed_in_at`,
								reviewPolicy: sql`blocker.review_policy`,
							},
						)}
					LIMIT 1
				)`}`.as("blocking_dependency_id"),
				// Nested SQL preserves outer-column qualification in SELECT projections.
				activeAttemptId: sql<string | null>`${sql`(
					SELECT a.id FROM ${workAttempts} a
					WHERE a.org_id=${params.orgId} AND a.work_item_id=${workItems.id}
						AND a.runtime_state IN ('queued','running','waiting','retrying')
						AND a.expires_at>${derivedAt}
						AND NOT ${unstartedOverdueCheckAttempt(db, { orgId: sql.raw("a.org_id"), workItemId: sql.raw("a.work_item_id"), runtimeState: sql.raw("a.runtime_state") }, derivedAt)}
					LIMIT 1
				)`}`.as("active_attempt_id"),
				hasResourceRequirement: sql<boolean>`${sql`EXISTS (
					SELECT 1 FROM ${workResourceRequirements} r
					WHERE r.org_id=${params.orgId} AND r.work_item_id=${workItems.id}
				)`}`.as("has_resource_requirement"),
				hasBudgetEnvelope: sql<boolean>`${sql`EXISTS (
					SELECT 1 FROM ${workBudgetEnvelopes} e
					WHERE e.org_id=${params.orgId} AND ${enabledPredicate} AND e.mode='stop' AND e.currency<>${CREDIT_BUDGET_CURRENCY}
						AND (
							(e.scope_type='organization' AND e.scope_id=${params.orgId})
							OR (e.scope_type='work_item' AND e.scope_id=${workItems.id})
							OR (e.scope_type='project' AND e.scope_id=${workItems.projectId})
							OR (e.scope_type='case' AND EXISTS (
								SELECT 1 FROM ${workCaseItems} ci
								WHERE ci.org_id=${params.orgId} AND ci.work_item_id=${workItems.id} AND ci.case_id=e.scope_id
							))
						)
				)`}`.as("has_budget_envelope"),
				hasSpentCreditBudget: sql<boolean>`${sql`EXISTS (
					SELECT 1 FROM ${workBudgetEnvelopes} e
					WHERE e.org_id=${params.orgId} AND ${enabledPredicate} AND e.currency=${CREDIT_BUDGET_CURRENCY}
						AND e.mode='stop' AND e.alerted_percent>=100
				)`}`.as("has_spent_credit_budget"),
			})
			.from(workItems)
			// bound-params: 40 Work IDs plus fixed org, currency and time predicates.
			.where(
				and(eq(workItems.orgId, params.orgId), anyIds(db, workItems.id, ids)),
			);
		const facts = new Map(
			rows.map(({ approvalPolicyRows, ...row }) => [
				row.id,
				{
					...row,
					approvalPolicy: decodeOrganizationApprovalPolicy(
						params.orgId,
						approvalPolicyRows,
					),
					item: normalizeWorkItemRow(row),
					ownerDelegated: Boolean(row.ownerDelegated),
					attemptLimitAvailable: Boolean(row.attemptLimitAvailable),
					latestTaskFailureId: row.latestTaskFailureId,
					unverifiedLandingAttemptId: row.unverifiedLandingAttemptId,
					settledResultFree: Boolean(row.settledResultFree),
				},
			]),
		);
		results.push(...ids.map((id) => facts.get(id)));
	}
	return results;
}
