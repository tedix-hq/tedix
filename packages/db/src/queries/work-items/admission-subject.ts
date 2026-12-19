import { workRunBlockWait } from "./run-block-waits";
import { workUndatedDeferralWait } from "./deferral";
import {
	decodeOrganizationApprovalPolicy,
	selectOrganizationApprovalPolicyRows,
} from "../os-approval-rules";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import {
	laneAgentFailures,
	laneLatestTaskFailure,
	laneRetryBackoff,
	laneRetryGrants,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { dependencyBlocks, workWaitsForChildren } from "./dependency-readiness";
import { rootAttemptBudgetAvailable } from "./child-delegation-tree";
import {
	ownerWorkDelegation,
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
} from "./planning-approval";
import { and, eq, sql, exists } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { capabilityLinks as d1CapabilityLinks } from "../../schema/capabilities";
import { orgCapabilities as d1OrgCapabilities } from "../../schema/capabilities";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
} from "../../schema/work-approvals";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workResourcePools as d1WorkResourcePools,
} from "../../schema/work-factory";
import { CREDIT_BUDGET_CURRENCY } from "../../schema/work-budget";
import {
	WorkControlError,
	buildActivePrincipalStatement,
	buildExternalSessionStatement,
} from "./factory-validation";
import { selectedStoredColumns } from "./factory-state";
import { buildWorkToolApprovalWaitStatement } from "./tool-approval-wait";
import { aggregateScalarRows } from "../../utils/select";
import { canonicalWorkPartyOwner } from "../external-agent-identity/canonical-party";
import {
	WorkAdmissionError,
	type Eligibility,
	type PreviewWorkAdmissionParams,
} from "./admissions";
import {
	buildApplicableEnvelopesStatement,
	buildRequirementsStatement,
} from "./admission-statements";
import { unstartedOverdueCheckAttempt } from "./attempt-expiry";

export type AdmissionSubject = Awaited<ReturnType<typeof loadAdmissionSubject>>;
export type Subject = AdmissionSubject["item"];

export function isDispatchedLane(item: Subject) {
	return item.executorType === "external_agent" && item.dispatchState !== null;
}

export async function loadAdmissionSubject(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
) {
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItemRelations = coreTable(db, d1WorkItemRelations);
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const workResourcePools = coreTable(db, d1WorkResourcePools);
	const linksStatement = db
		.select({ slug: orgCapabilities.slug, id: orgCapabilities.id })
		.from(capabilityLinks)
		.innerJoin(
			orgCapabilities,
			and(
				eq(orgCapabilities.id, capabilityLinks.capabilityId),
				eq(orgCapabilities.organizationId, p.orgId),
				eq(orgCapabilities.status, "active"),
			),
		)
		.where(
			and(
				eq(capabilityLinks.organizationId, p.orgId),
				p.executorType === "human"
					? sql`${booleanValue(db, false)}`
					: eq(capabilityLinks.entityKind, p.executorType),
				eq(capabilityLinks.entityId, p.executorId),
			),
		)
		.limit(1000);
	const approvalsStatement = db
		.select({
			workItemId: workApprovalProposals.workItemId,
			workItemVersion: workItems.version,
			authorityKey: workApprovalProposals.authorityKey,
			action: workApprovalProposals.action,
			deciderType: workApprovalDecisions.deciderType,
			deciderId: workApprovalDecisions.deciderId,
		})
		.from(workApprovalProposals)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workApprovalProposals.orgId),
				eq(workItems.id, workApprovalProposals.workItemId),
				matchesWorkApprovalVersion(db, workItems),
				ownerWorkApprovalIsCurrent(db, workItems, p.now),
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
				eq(workApprovalProposals.orgId, p.orgId),
				eq(workApprovalProposals.workItemId, p.workItemId),
				eq(workApprovalProposals.status, "approved"),
				sql`(${workApprovalProposals.expiresAt} IS NULL OR ${workApprovalProposals.expiresAt}>${p.now})`,
			),
		)
		.limit(1000);
	const subjectStatement = db
		.select({
			...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
			waitsForChildren: workWaitsForChildren(db, workItems).as(
				"waits_for_children",
			),
			approvalPolicyRows: selectOrganizationApprovalPolicyRows(
				db,
				workItems.orgId,
			).as("admission_policy_rows"),
			humanWait: workHasUnresolvedHumanInteraction(db, p.now).as("human_wait"),
			runBlockWait: workRunBlockWait(db, p.now).as("run_block_wait"),
			undatedDeferralWait: workUndatedDeferralWait(db).as(
				"undated_deferral_wait",
			),
			activePrincipal:
				sql<boolean>`${exists(buildActivePrincipalStatement(db, { orgId: p.orgId, type: p.executorType === "human" ? "user" : p.executorType, id: p.executorId }))}`.as(
					"active_principal",
				),
			executorOwnerUserId: sql<
				string | null
			>`${sql`(SELECT ${canonicalWorkPartyOwner(db, coreTable(db, d1ExternalAgentPrincipals))} FROM ${coreTable(db, d1ExternalAgentPrincipals)} WHERE organization_id=${p.orgId} AND id=${p.executorId} LIMIT 1)`}`.as(
				"executor_owner_user_id",
			),
			makerCapacity: sql<
				number | null
			>`${sql`(SELECT capacity FROM ${workResourcePools} maker WHERE maker.org_id=${p.orgId} AND ${coreStore(db) === "postgres" ? sql`maker.enabled` : sql`maker.enabled=1`} AND maker.resource_key=${jsonRead(db, workItems.metadata, ["laneExecution", "makerResourceKey"])} LIMIT 1)`}`.as(
				"maker_capacity",
			),
			laneVerdict:
				sql<boolean>`${sql`EXISTS (SELECT 1 FROM ${workAttempts} verdict WHERE verdict.org_id=${p.orgId} AND verdict.work_item_id=${workItems.id} AND verdict.outcome='rejected' AND ${jsonRead(db, sql`verdict.metadata`, ["dispatchVersion"], "number")}=${workItems.version})`}`.as(
					"lane_verdict",
				),
			laneUsed: laneAgentFailures(db).mapWith(Number).as("lane_used"),
			laneGranted: laneRetryGrants(db).mapWith(Number).as("lane_granted"),
			links: aggregateScalarRows(
				db,
				linksStatement,
				"admission_capabilities",
			).as("capability_rows"),
			approvals: aggregateScalarRows(
				db,
				approvalsStatement,
				"admission_approvals",
			).as("approval_rows"),
			requirements: aggregateScalarRows(
				db,
				buildRequirementsStatement(db, {
					orgId: p.orgId,
					workItemId: p.workItemId,
					at: p.now,
				}),
				"admission_resources",
			).as("resource_rows"),
			envelopes: aggregateScalarRows(
				db,
				buildApplicableEnvelopesStatement(db, {
					orgId: p.orgId,
					workItemId: p.workItemId,
					projectId: sql`${workItems.projectId}`,
					at: p.now,
				}),
				"admission_envelopes",
			).as("envelope_rows"),
			approvalWait: aggregateScalarRows(
				db,
				buildWorkToolApprovalWaitStatement(db, {
					orgId: p.orgId,
					workItemId: p.workItemId,
					workVersion: sql`${workItems.version}`,
					now: p.now,
				}),
				"admission_tool_wait",
			).as("tool_wait_rows"),
			hasSpentCredits:
				sql<boolean>`${sql`EXISTS (SELECT 1 FROM ${coreTable(db, d1WorkBudgetEnvelopes)} credit WHERE credit.org_id=${p.orgId} AND ${coreStore(db) === "postgres" ? sql`credit.enabled` : sql`credit.enabled=1`} AND credit.currency=${CREDIT_BUDGET_CURRENCY} AND credit.mode='stop' AND credit.alerted_percent>=100)`}`.as(
					"has_spent_credits",
				),
			attemptLimitAvailable: workAttemptLimitAvailable(db).as(
				"attempt_limit_available",
			),
			ownerDelegated: ownerWorkDelegation(db, workItems, p.now).as(
				"owner_delegated",
			),
			rootBudgetAvailable:
				sql<boolean>`${rootAttemptBudgetAvailable(db, workItems.orgId, workItems.id, p.now)}`.as(
					"root_budget_available",
				),
			runningAttemptId: sql<string | null>`${sql`(
			SELECT a.id FROM ${workAttempts} a WHERE a.org_id=${p.orgId}
			AND a.work_item_id=${workItems.id} AND a.runtime_state IN ('queued','running','waiting','retrying')
			AND a.expires_at>${p.now}
			AND NOT ${unstartedOverdueCheckAttempt(
				db,
				{
					orgId: sql`a.org_id`,
					workItemId: sql`a.work_item_id`,
					runtimeState: sql`a.runtime_state`,
				},
				p.now,
			)}
			LIMIT 1
		)`}`.as("running_attempt_id"),
			blockingRelationId: sql<string | null>`${sql`(
			SELECT r.id FROM ${workItemRelations} r JOIN ${workItems} blocker ON blocker.org_id=r.org_id AND blocker.id=r.from_work_item_id
			WHERE r.org_id=${p.orgId} AND r.to_work_item_id=${workItems.id} AND r.relation_type='blocks'
			AND ${dependencyBlocks(
				db,
				{
					orgId: sql`r.org_id`,
					fromId: sql`r.from_work_item_id`,
					toId: sql`r.to_work_item_id`,
					metadata: sql`r.metadata`,
				},
				{
					disposition: sql`blocker.disposition`,
					handedInAt: sql`blocker.handed_in_at`,
					reviewPolicy: sql`blocker.review_policy`,
				},
			)} LIMIT 1
		)`}`.as("blocking_relation_id"),
		})
		.from(sql`(SELECT 1) AS admission_subject`)
		.leftJoin(
			workItems,
			and(eq(workItems.orgId, p.orgId), eq(workItems.id, p.workItemId)),
		)
		.limit(1);
	// Retry predicates have their own statement to stay within D1's bind limit.
	const retryStatement = db
		.select({
			available: workAttemptLimitAvailable(db).as("lane_retry_available"),
			wait: laneRetryBackoff(db, p.now).as("lane_retry_wait"),
			latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.id, p.workItemId),
				eq(workItems.executorType, "external_agent"),
				sql`${workItems.dispatchState} IS NOT NULL`,
			),
		);
	const [[row], [retry], [session] = []] =
		p.executorType === "external_agent"
			? await db.batch([
					subjectStatement,
					retryStatement,
					buildExternalSessionStatement(db, {
						orgId: p.orgId,
						principalId: p.executorId,
						sessionId: p.executorSessionId ?? "",
						externalSessionKey: p.externalSessionKey ?? "",
					}),
				])
			: await db.batch([subjectStatement, retryStatement]);
	const approvalPolicy = decodeOrganizationApprovalPolicy(
		p.orgId,
		row?.approvalPolicyRows ?? [],
	);
	if (!row?.activePrincipal)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			`${p.executorType === "human" ? "user" : p.executorType}:${p.executorId} is not active in organization ${p.orgId}`,
		);
	const { approvalPolicyRows: _approvalPolicyRows, ...facts } = row;
	if (p.executorType === "external_agent") {
		if (!p.executorSessionId || !p.externalSessionKey)
			throw new WorkAdmissionError(
				"stale_specification",
				"External admission requires exact session key",
			);
		if (!session)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"External-agent session fence is not active",
			);
	}
	if (!facts.id)
		throw new WorkControlError(
			"NOT_FOUND",
			`Work Item ${p.workItemId} was not found`,
		);
	const item = facts as Eligibility["item"] & typeof facts;
	return { item, approvalPolicy, session, retry };
}
