import { currentExecutorName } from "@tedix/api-contract/utils/legacy-executor-name";
import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { workRunBlockWait } from "./run-block";
import { workUndatedDeferralWait } from "./deferral";
import { isReviewExcludedSession, workReviewWaitDetail } from "./hand-in";
import {
	approvalPolicyRevisionFence,
	decodeOrganizationApprovalPolicy,
	selectOrganizationApprovalPolicyRows,
} from "../os-approval-rules";
import {
	evaluateOrganizationApprovalPolicy,
	type OrganizationApprovalPolicy,
} from "@tedix/api-contract/utils/organization-approval-policy";
import {
	workHasUnresolvedHumanInteraction,
	HUMAN_WAIT_DETAIL,
} from "./human-wait";
import {
	laneAgentFailures,
	laneLatestTaskFailure,
	laneRetryBackoff,
	laneRetryGrants,
	workAttemptLimitAvailable,
	workAttemptLimitReason,
} from "./attempt-limit";
import { dependencyBlocks } from "./dependency-readiness";
import type { TaskContractTerms } from "@tedix/api-contract/schemas/task-contract-terms";
import { taskContractRefusal } from "./task-contract";
import { findSpentCreditBudget } from "./budgets";
import {
	workDelegationAncestors,
	inheritedChildAuthority,
	rootAttemptBudgetAvailable,
} from "./child-delegation";
import { capApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-items";
import { WORK_DELEGATION_DEFAULTS } from "@tedix/api-contract/schemas/lane-execution";
import {
	ownerWorkDelegation,
	ownerWorkApprovalStatements,
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
} from "./planning-approval";
import {
	LaneExecutionPolicySchema,
	laneResourceKeys,
	type LaneExecutionPolicy,
} from "@tedix/api-contract/schemas/lane-execution";
import { and, eq, ne, or, sql, exists, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { OrganizationResourceClaim } from "../durable-sqlite/organization-work-state-rpc";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonRead,
} from "../../core-store/dialect";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { capabilityLinks as d1CapabilityLinks } from "../../schema/capabilities";
import { orgCapabilities as d1OrgCapabilities } from "../../schema/capabilities";
import {
	workAttempts as d1WorkAttempts,
	workEvents as d1WorkEvents,
	workItemRelations as d1WorkItemRelations,
	workItems as d1WorkItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import {
	workAdmissions as d1WorkAdmissions,
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workBudgetReservations as d1WorkBudgetReservations,
	workCaseItems as d1WorkCaseItems,
	workResourcePools as d1WorkResourcePools,
	workResourceRequirements as d1WorkResourceRequirements,
	workResourceReservations as d1WorkResourceReservations,
	type WorkAdmission,
	CREDIT_BUDGET_CURRENCY,
} from "../../schema/work-factory";
import {
	WorkControlError,
	buildActivePrincipalStatement,
	buildExternalSessionStatement,
	requireWorkItem,
} from "./factory-validation";
import {
	evaluateWorkAdmissionApprovals,
	evaluateWorkAdmissionEligibility,
	independentWorkApprovals,
	isRunnerOwnerDecision,
	secondRiskApprovalDetail,
} from "./admission-approval-policy";
import {
	isRunStopHeld,
	RUN_STOP_HOLD_REASON,
	selectedStoredColumns,
} from "./factory-state";
import { hasActivePurposeContext } from "./purpose";
import { buildWorkToolApprovalWaitStatement } from "./tool-approval-wait";
import { chunkForBoundParams } from "../../utils/batch";
import { aggregateScalarRows } from "../../utils/select";
import { canonicalWorkPartyOwner } from "../external-agent-identity/canonical-party";
import { noteWorkItemChange } from "../../core-store/work-change";

export type WorkAdmissionRejectionCode =
	| "not_accepted"
	| "purpose_blocked"
	| "dependencies_blocked"
	| "capability_blocked"
	| "approval_blocked"
	| "task_contract_blocked"
	| "resource_blocked"
	| "budget_blocked"
	| "already_running"
	| "evaluation_required"
	| "stale_specification";
export const WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP = 500;
export const WORK_ADMISSION_BUDGET_ENVELOPE_CAP = 1000;
// A reservation row binds 12 parameters and D1 allows 100 per statement.
const RESERVATION_ROWS_PER_STATEMENT = 8;

export class WorkAdmissionError extends WorkControlError {
	constructor(
		readonly rejectionCode: WorkAdmissionRejectionCode,
		message: string,
	) {
		super("NOT_ELIGIBLE", message);
		this.name = "WorkAdmissionError";
	}
}
/**
 * An admission specification that references resource keys with no enabled
 * pool in the organization. Pools are owner-registered; a specification never
 * creates one, so the caller gets the exact missing keys back.
 */
export class WorkAdmissionSpecificationError extends WorkControlError {
	constructor(readonly missingResourceKeys: string[]) {
		super(
			"NOT_ELIGIBLE",
			`No enabled resource pool for ${missingResourceKeys.join(", ")}`,
		);
		this.name = "WorkAdmissionSpecificationError";
	}
}
export interface EvaluateWorkAdmissionParams {
	id: string;
	orgId: string;
	workItemId: string;
	expectedWorkItemVersion: number;
	expectedAdmissionSpecRevision: string;
	executorType: "human" | "tedi" | "external_agent";
	executorId: string;
	executorSessionId?: string;
	externalSessionKey?: string;
	maxCostMicros?: number | null;
	leaseTtlMs: number;
	now: string;
}
export type PreviewWorkAdmissionParams = Omit<
	EvaluateWorkAdmissionParams,
	"id" | "leaseTtlMs"
>;

type Eligibility = {
	approvalPolicy?: OrganizationApprovalPolicy;
	item: Awaited<ReturnType<typeof requireWorkItem>>;
	requirements: Awaited<ReturnType<typeof buildRequirementsStatement>>;
	envelopes: Awaited<ReturnType<typeof buildApplicableEnvelopesStatement>>;
	rejection?: { code: WorkAdmissionRejectionCode; reason: string };
};

function buildRequirementsStatement(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; at: string },
) {
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workResourcePools = coreTable(db, d1WorkResourcePools);
	return db
		.select({
			resourceKey: workResourceRequirements.resourceKey,
			quantity: workResourceRequirements.quantity,
			poolId: workResourcePools.id,
			poolVersion: workResourcePools.version,
			capacity: workResourcePools.capacity,
			reserved:
				sql<number>`COALESCE((SELECT SUM(r.quantity) FROM work_resource_reservations r WHERE r.org_id=${p.orgId} AND r.pool_id="work_resource_pools"."id" AND r.state='active' AND r.expires_at>${p.at}),0)`
					.mapWith(Number)
					.as("reserved"),
		})
		.from(workResourceRequirements)
		.leftJoin(
			workResourcePools,
			and(
				eq(workResourcePools.orgId, workResourceRequirements.orgId),
				eq(workResourcePools.resourceKey, workResourceRequirements.resourceKey),
				eq(workResourcePools.enabled, true),
			),
		)
		.where(
			and(
				eq(workResourceRequirements.orgId, p.orgId),
				eq(workResourceRequirements.workItemId, p.workItemId),
			),
		)
		.limit(WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP + 1);
}
function buildApplicableEnvelopesStatement(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		ancestorIds?: string[];
		projectId: string | SQL | null;
		at: string;
	},
) {
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	return db
		.select({
			id: workBudgetEnvelopes.id,
			version: workBudgetEnvelopes.version,
			scopeType: workBudgetEnvelopes.scopeType,
			scopeId: workBudgetEnvelopes.scopeId,
			mode: workBudgetEnvelopes.mode,
			limitMicros: workBudgetEnvelopes.limitMicros,
			reservationMicros: workBudgetEnvelopes.reservationMicros,
			committed:
				sql<number>`COALESCE((SELECT SUM(CASE WHEN r.state='consumed' THEN COALESCE(r.consumed_micros,r.amount_micros) ELSE r.amount_micros END) FROM work_budget_reservations r WHERE r.org_id=${p.orgId} AND r.envelope_id="work_budget_envelopes"."id" AND (r.state='consumed' OR (r.state='active' AND r.expires_at>${p.at}))),0)`
					.mapWith(Number)
					.as("committed"),
		})
		.from(workBudgetEnvelopes)
		.where(
			and(
				eq(workBudgetEnvelopes.orgId, p.orgId),
				eq(workBudgetEnvelopes.enabled, true),
				// Credit budgets are enforced by the organization wallet as credits are spent.
				ne(workBudgetEnvelopes.currency, CREDIT_BUDGET_CURRENCY),
				or(
					and(
						eq(workBudgetEnvelopes.scopeType, "organization"),
						eq(workBudgetEnvelopes.scopeId, p.orgId),
					),
					and(
						eq(workBudgetEnvelopes.scopeType, "work_item"),
						anyIds(db, workBudgetEnvelopes.scopeId, [
							p.workItemId,
							...(p.ancestorIds ?? []),
						]),
					),
					p.projectId
						? and(
								eq(workBudgetEnvelopes.scopeType, "project"),
								eq(workBudgetEnvelopes.scopeId, p.projectId),
							)
						: undefined,
					and(
						eq(workBudgetEnvelopes.scopeType, "case"),
						sql`EXISTS (SELECT 1 FROM ${workCaseItems} admission_case WHERE admission_case.org_id=${p.orgId} AND admission_case.work_item_id=${p.workItemId} AND admission_case.case_id=${workBudgetEnvelopes.scopeId})`,
					),
				),
			),
		)
		.limit(WORK_ADMISSION_BUDGET_ENVELOPE_CAP + 1);
}

/** Parent links, not caller-declared depth, determine the delegation boundary. */
async function loadLanePolicy(
	db: DbQueryClient,
	item: Eligibility["item"],
): Promise<{ policy?: LaneExecutionPolicy; rejection?: string }> {
	const workItems = coreTable(db, d1WorkItems);
	type Node = Pick<
		Eligibility["item"],
		"id" | "parentWorkItemId" | "metadata" | "delegationDepth" | "maxAttempts"
	>;
	const nodes: Node[] = [item];
	const seen = new Set([item.id]);
	let parentId = item.parentWorkItemId;
	while (parentId) {
		if (seen.has(parentId))
			return { rejection: "Lane ancestry contains a cycle" };
		// The existing policy permits at most ten delegation edges.
		if (nodes.length > 10)
			return { rejection: "Lane ancestry exceeds the admission depth cap" };
		const parent = (
			await db
				.select({
					id: workItems.id,
					parentWorkItemId: workItems.parentWorkItemId,
					metadata: workItems.metadata,
					delegationDepth: workItems.delegationDepth,
					maxAttempts: workItems.maxAttempts,
				})
				.from(workItems)
				.where(and(eq(workItems.orgId, item.orgId), eq(workItems.id, parentId)))
				.limit(1)
		)[0];
		if (!parent)
			return { rejection: "Lane ancestor is missing from this organization" };
		nodes.push(parent);
		seen.add(parent.id);
		parentId = parent.parentWorkItemId;
	}
	let inherited: LaneExecutionPolicy | undefined;
	let depth = -1;
	for (const node of nodes.reverse()) {
		if (node.metadata?.laneExecution === undefined) {
			if (inherited)
				return {
					rejection: "Delegated Work must retain its ancestor lane policy",
				};
			continue;
		}
		const parsed = LaneExecutionPolicySchema.safeParse({
			...(node.metadata.laneExecution as object),
			delegationDepth: node.delegationDepth,
			maxAttempts: node.maxAttempts,
		});
		if (!parsed.success) return { rejection: "Invalid lane execution policy" };
		const policy = parsed.data;
		depth++;
		if (policy.delegationDepth !== depth || depth > policy.maxDelegationDepth)
			return {
				rejection:
					"Lane delegation depth does not match its ancestry or is exhausted",
			};
		if (
			inherited &&
			(policy.maxDelegationDepth > inherited.maxDelegationDepth ||
				policy.maxAttempts > inherited.maxAttempts ||
				(policy.maxDescendants ?? WORK_DELEGATION_DEFAULTS.maxDescendants) >
					(inherited.maxDescendants ??
						WORK_DELEGATION_DEFAULTS.maxDescendants) ||
				capApprovalMode(
					policy.approvalMode ?? "auto",
					inherited.approvalMode ?? "auto",
				) !== (policy.approvalMode ?? "auto") ||
				policy.executors.some(
					(e) =>
						!inherited!.executors.some(
							(allowed) =>
								allowed.principalType === e.principalType &&
								allowed.principalId === e.principalId &&
								allowed.resourceKey === e.resourceKey &&
								allowed.costMicros === e.costMicros &&
								e.capabilities.every((c) => allowed.capabilities.includes(c)),
						),
				) ||
				policy.makerResourceKey !== inherited.makerResourceKey ||
				policy.reservedSlots < inherited.reservedSlots ||
				inherited.sharedResourceKeys.some(
					(key) => !policy.sharedResourceKeys.includes(key),
				) ||
				inherited.budgetEnvelopeIds.some(
					(id) => !policy.budgetEnvelopeIds.includes(id),
				))
		)
			return { rejection: "Delegated Work weakens its ancestor lane controls" };
		inherited = policy;
	}
	return { policy: inherited };
}

async function evaluate(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
): Promise<Eligibility> {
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
	const [row] = await db
		.select({
			...selectedStoredColumns(db, d1WorkItems, workItemStoredColumns),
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
			activeSession:
				p.executorType === "external_agent"
					? sql<boolean>`${exists(buildExternalSessionStatement(db, { orgId: p.orgId, principalId: p.executorId, sessionId: p.executorSessionId ?? "", externalSessionKey: p.externalSessionKey ?? "" }))}`.as(
							"active_session",
						)
					: sql<boolean>`${booleanValue(db, true)}`.as("active_session"),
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
			AND a.expires_at>${p.now} LIMIT 1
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
		if (!facts.activeSession)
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
	const empty = { item, requirements: [], envelopes: [] };
	const contractRefusal = await taskContractRefusal(db, item, p.now);
	if (contractRefusal)
		return {
			...empty,
			rejection: { code: "task_contract_blocked", reason: contractRefusal },
		};

	if (
		item.version !== p.expectedWorkItemVersion ||
		item.admissionSpecRevision !== p.expectedAdmissionSpecRevision
	)
		return {
			...empty,
			rejection: {
				code: "stale_specification",
				reason: "Work Item specification changed",
			},
		};
	if (item.disposition !== "accepted")
		return {
			...empty,
			rejection: { code: "not_accepted", reason: "Work Item is not accepted" },
		};
	if (isRunStopHeld(item) && !facts.runningAttemptId)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: RUN_STOP_HOLD_REASON,
			},
		};
	const reviewWait = workReviewWaitDetail(item);
	const excludedSession = isReviewExcludedSession(item, {
		sessionId: p.executorSessionId,
		sessionKey: p.externalSessionKey,
	});
	if (reviewWait || excludedSession)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason:
					reviewWait ??
					"The session that handed in the result cannot check it; start a fresh session",
			},
		};
	// Reassignment changes the admission spec revision even when the Work
	// version stays the same. The Attempt insert fences that revision.
	const assignedHarness =
		item.executorType == null || item.executorType === "external_agent"
			? LocalExecutorSchema.safeParse(
					item.executorId ?? item.metadata?.executor,
				).data
			: undefined;
	const modelRequirement = laneDispatchModelRequirement(
		item.metadata?.laneDispatch,
	);
	if (assignedHarness || modelRequirement) {
		const session =
			p.executorType === "external_agent"
				? (
						await buildExternalSessionStatement(db, {
							orgId: p.orgId,
							principalId: p.executorId,
							sessionId: p.executorSessionId ?? "",
							externalSessionKey: p.externalSessionKey ?? "",
						})
					)[0]
				: undefined;
		const harness = session ? currentExecutorName(session.harness) : undefined;
		if (assignedHarness && harness !== currentExecutorName(assignedHarness))
			return {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason: `Work is assigned to ${assignedHarness}; ${session ? `the verified session reports ${session.harness}` : `the ${p.executorType} executor has no matching external Agent-Session`}`,
				},
			};
		const reported = session
			? `${session.modelProvider}/${session.modelId}`
			: undefined;
		if (
			modelRequirement &&
			(!session ||
				harness !== currentExecutorName(modelRequirement.executor ?? "") ||
				!modelRequirement.model ||
				(session.modelId !== modelRequirement.model &&
					reported !== modelRequirement.model))
		)
			return {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason:
						modelRequirement.executor && modelRequirement.model
							? `Work requires a ${modelRequirement.executor} session on model ${modelRequirement.model}` +
								(session
									? `; the session reports ${session.harness} on ${reported}`
									: `; the ${p.executorType} executor has no matching external Agent-Session`)
							: "The Work's model requirement is incomplete",
				},
			};
	}
	if (facts.runBlockWait)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: facts.runBlockWait },
		};
	if (facts.undatedDeferralWait)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: `Waiting. ${facts.undatedDeferralWait.trim().replace(/\s+/g, " ").slice(0, 1700)}. Update the Work when the blocker clears.`,
			},
		};
	if (facts.humanWait)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: HUMAN_WAIT_DETAIL },
		};
	const dispatchedLane =
		item.executorType === "external_agent" && item.dispatchState !== null;
	if (!dispatchedLane && !facts.attemptLimitAvailable)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: workAttemptLimitReason(item),
			},
		};
	if (dispatchedLane) {
		// The main admission query already reaches D1's bound-parameter limit.
		const [retry] = await db
			.select({
				available: workAttemptLimitAvailable(db).as("lane_retry_available"),
				wait: laneRetryBackoff(db, p.now).as("lane_retry_wait"),
				latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
			})
			.from(workItems)
			.where(and(eq(workItems.orgId, p.orgId), eq(workItems.id, p.workItemId)));
		if (!retry?.available || retry.wait)
			return {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: retry?.available
						? retry.wait!
						: workAttemptLimitReason(item, retry?.latestTaskFailureId),
				},
			};
	}
	const lane = await loadLanePolicy(db, item);
	if (lane.rejection)
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: lane.rejection },
		};
	const ancestors = await workDelegationAncestors(db, item);
	const root = ancestors.at(-1)!;
	let inheritedAuthority = false;
	try {
		inheritedAuthority = await inheritedChildAuthority(
			db,
			item,
			{
				type: p.executorType,
				id: p.executorId,
			},
			p.now,
		);
	} catch (error) {
		if (!(error instanceof WorkControlError)) throw error;
		return {
			...empty,
			rejection: { code: "evaluation_required", reason: error.message },
		};
	}
	{
		const [budget] =
			ancestors.length === 1
				? [{ available: facts.rootBudgetAvailable }]
				: await db
						.select({
							available: sql<boolean>`${rootAttemptBudgetAvailable(db, p.orgId, root.id, p.now)}`,
						})
						.from(workItems)
						.where(eq(workItems.id, root.id))
						.limit(1);
		if (!budget?.available)
			return {
				...empty,
				rejection: {
					code: "budget_blocked",
					reason: "Root Work attempt budget exhausted",
				},
			};
	}
	if (facts.runningAttemptId)
		return {
			...empty,
			rejection: {
				code: "already_running",
				reason: "An active attempt already owns this Work Item",
			},
		};
	const approvalWait = facts.approvalWait[0];
	if (approvalWait)
		return {
			...empty,
			rejection: {
				code: "approval_blocked",
				reason: `Waiting for exact-call approval ${approvalWait.id}`,
			},
		};
	if (facts.blockingRelationId)
		return {
			...empty,
			rejection: {
				code: "dependencies_blocked",
				reason: "A blocking dependency is non-terminal",
			},
		};
	const links = facts.links;
	const missing = findMissingCapability(
		item.requiredCapabilities,
		capabilityKeys(links.flatMap((x) => [x.slug, x.id])),
	);
	if (missing)
		return {
			...empty,
			rejection: {
				code: "capability_blocked",
				reason: `Executor lacks capability ${missing}`,
			},
		};
	const approvals = facts.approvals;
	// An approval counts only from a second party: not the executor itself
	// (such as a designated approval tedi admitting its own run), and not the
	// owner whose owner-host agent then executes the Work.
	const ownerDelegated = Boolean(facts.ownerDelegated);
	const runnerOwnerIds =
		p.executorType === "external_agent" && facts.executorOwnerUserId
			? [facts.executorOwnerUserId]
			: [];
	const independentApprovals = independentWorkApprovals(
		item,
		approvals,
		{
			type: p.executorType === "human" ? "user" : p.executorType,
			id: p.executorId,
			ownerUserIds: runnerOwnerIds,
		},
		ownerDelegated,
	);
	const missingApproval = evaluateWorkAdmissionApprovals(
		item,
		independentApprovals,
		inheritedAuthority || ownerDelegated,
		approvalPolicy,
	).missingAuthorities[0];
	if (missingApproval)
		return {
			...empty,
			rejection: {
				code: "approval_blocked",
				reason:
					missingApproval === `risk:${item.riskLevel}` &&
					approvals.some(
						(approval) =>
							approval.authorityKey === missingApproval &&
							isRunnerOwnerDecision(approval, runnerOwnerIds),
					)
						? `Approval ${missingApproval} is missing. ${secondRiskApprovalDetail(item.riskLevel)}`
						: `Approval ${missingApproval} is missing`,
			},
		};
	const requirementFacts = {
		rows: facts.requirements.slice(0, WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP),
		truncated:
			facts.requirements.length > WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
	};
	if (requirementFacts.truncated)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: `Resource requirements exceed the authoritative admission cap of ${WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP}`,
			},
		};
	const requirements = requirementFacts.rows;
	const blockedResource = requirements.find(
		(x) =>
			!x.poolId || x.capacity === null || x.reserved + x.quantity > x.capacity,
	);
	if (blockedResource)
		return {
			item,
			requirements,
			envelopes: [],
			rejection: {
				code: "resource_blocked",
				reason: `Resource ${blockedResource.resourceKey} lacks capacity`,
			},
		};
	const envelopeRows = item.metadata?.childDelegation
		? await buildApplicableEnvelopesStatement(db, {
				orgId: p.orgId,
				workItemId: p.workItemId,
				projectId: item.projectId,
				ancestorIds: ancestors.slice(1).map((node) => node.id),
				at: p.now,
			})
		: facts.envelopes;
	const envelopeFacts = {
		rows: envelopeRows.slice(0, WORK_ADMISSION_BUDGET_ENVELOPE_CAP),
		truncated: envelopeRows.length > WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	};
	if (envelopeFacts.truncated)
		return {
			...empty,
			rejection: {
				code: "evaluation_required",
				reason: `Applicable budget envelopes exceed the authoritative admission cap of ${WORK_ADMISSION_BUDGET_ENVELOPE_CAP}`,
			},
		};
	const envelopes = envelopeFacts.rows;
	if (lane.policy) {
		const reject = (reason: string): Eligibility => ({
			item,
			requirements,
			envelopes,
			rejection: { code: "evaluation_required", reason },
		});
		const policy = lane.policy;
		const makerPool =
			facts.makerCapacity === null
				? undefined
				: { capacity: facts.makerCapacity };
		if (
			!makerPool ||
			policy.sharedResourceKeys.some((key) => {
				const shared = requirements.find((r) => r.resourceKey === key);
				return (
					!shared?.capacity ||
					makerPool.capacity + policy.reservedSlots > shared.capacity
				);
			})
		)
			return reject(
				"Lane maker pool must leave the configured verification and closure slots",
			);
		const executor = policy.executors.find(
			(e) =>
				e.principalType === p.executorType && e.principalId === p.executorId,
		);
		if (!executor || executor.costMicros === null)
			return reject("Lane executor or its pricing is unavailable");
		// Only failures attributed to the agent on this revision spend its
		// retry budget. A policy verdict still stands until the Work is revised.
		const verdict = facts.laneVerdict;
		if (verdict && !dispatchedLane)
			return reject(
				"Lane verdict stands for this Work revision; revise the Work before retrying",
			);
		if (facts.laneUsed >= policy.maxAttempts + facts.laneGranted)
			return reject("Lane retry budget exhausted");
		if (
			laneResourceKeys(policy, executor).some(
				(key) =>
					!requirements.some((r) => r.resourceKey === key && r.quantity === 1),
			)
		)
			return reject(
				"Lane shared, maker and executor reservations must be declared",
			);
		if (
			policy.budgetEnvelopeIds.some(
				(id) =>
					!envelopes.some(
						(e) => e.id === id && e.reservationMicros >= executor.costMicros!,
					),
			)
		)
			return reject(
				"Lane budget reservations must cover the known executor cost",
			);
		if (
			findMissingCapability(
				item.requiredCapabilities,
				capabilityKeys(executor.capabilities),
			)
		)
			return reject("Configured lane executor lacks a required capability");
	}
	const blockedBudget = envelopes.find(
		(x) =>
			x.mode === "stop" && x.committed + x.reservationMicros > x.limitMicros,
	);
	if (blockedBudget)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: "budget_blocked",
				reason: `Budget ${blockedBudget.id} lacks capacity`,
			},
		};
	const spentCredits = facts.hasSpentCredits
		? await findSpentCreditBudget(db, {
				orgId: item.orgId,
				workItemId: item.id,
			})
		: null;
	if (spentCredits)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: "budget_blocked",
				reason: `The ${spentCredits.scopeType.replace("_", " ")} credit budget is used up; raise its limit to continue`,
			},
		};
	const eligibility = evaluateWorkAdmissionEligibility(item, {
		purposeActive: hasActivePurposeContext(item, p.now, ownerDelegated),
		activeAttemptId: null,
		blockingDependencyId: null,
		missingCapability: null,
		approval: evaluateWorkAdmissionApprovals(
			item,
			independentApprovals,
			inheritedAuthority || ownerDelegated,
			approvalPolicy,
		),
		blockedResourceKey: null,
		budgetBlocked: false,
	});
	if (!eligibility.eligible)
		return {
			item,
			requirements,
			envelopes,
			rejection: {
				code: eligibility.blocker ?? "evaluation_required",
				reason:
					eligibility.detail ?? "Admission eligibility was not established",
			},
		};
	return { item, requirements, envelopes, approvalPolicy };
}

/** Read current executor eligibility without creating admission or reservation records. */
export async function previewWorkAdmission(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
): Promise<Eligibility> {
	return evaluate(db, p);
}

function rejectionKey(
	p: EvaluateWorkAdmissionParams,
	code: WorkAdmissionRejectionCode,
) {
	const window = Math.floor(Date.parse(p.now) / 60_000);
	return `${p.orgId}:${p.workItemId}:${p.expectedAdmissionSpecRevision}:${p.executorType}:${p.executorId}:${code}:${window}`;
}
export async function evaluateAndRecordWorkAdmission(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
): Promise<WorkAdmission> {
	if (
		!Number.isFinite(p.leaseTtlMs) ||
		p.leaseTtlMs < 1000 ||
		p.leaseTtlMs > 3_600_000
	)
		throw new WorkAdmissionError(
			"stale_specification",
			"leaseTtlMs must be 1000..3600000",
		);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const eligibility = await previewWorkAdmission(db, p);
	if (eligibility.rejection) {
		const key = rejectionKey(p, eligibility.rejection.code);
		const rejectionExpiresAt = new Date(
			(Math.floor(Date.parse(p.now) / 60_000) + 1) * 60_000,
		).toISOString();
		try {
			return (
				await db
					.insert(workAdmissions)
					.values({
						id: p.id,
						orgId: p.orgId,
						workItemId: p.workItemId,
						workItemVersion: eligibility.item.version,
						admissionSpecRevision: eligibility.item.admissionSpecRevision,
						executorType: p.executorType,
						executorId: p.executorId,
						executorSessionId: p.executorSessionId,
						externalSessionKey: p.externalSessionKey,
						decision: "rejected",
						rejectionCode: eligibility.rejection.code,
						rejectionReason: eligibility.rejection.reason,
						rejectionKey: key,
						maxCostMicros: p.maxCostMicros,
						decidedAt: p.now,
						expiresAt: rejectionExpiresAt,
						createdAt: p.now,
					})
					.returning()
			)[0]!;
		} catch {
			const existing = (
				await db
					.select()
					.from(workAdmissions)
					.where(
						and(
							eq(workAdmissions.orgId, p.orgId),
							eq(workAdmissions.rejectionKey, key),
							eq(workAdmissions.decision, "rejected"),
							sql`${workAdmissions.expiresAt}>${p.now}`,
						),
					)
					.limit(1)
			)[0];
			if (existing) return existing;
			throw new WorkAdmissionError(
				eligibility.rejection.code,
				eligibility.rejection.reason,
			);
		}
	}
	const { statements, admissionResultIndex } = buildWorkAdmissionStatements(
		db,
		p,
		eligibility,
	);
	try {
		const results = await db.batch(statements);
		const admission = (results[admissionResultIndex] as WorkAdmission[])[0];
		if (!admission)
			throw new WorkAdmissionError(
				"stale_specification",
				"Work or executor eligibility changed before admission",
			);
		return admission;
	} catch (error) {
		rethrowWorkAdmissionWriteError(error);
	}
}
/** Prepare the admission and reservations for the Attempt's atomic start batch. */
export async function prepareWorkAdmission(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
) {
	if (
		!Number.isFinite(p.leaseTtlMs) ||
		p.leaseTtlMs < 1000 ||
		p.leaseTtlMs > 3_600_000
	)
		throw new WorkAdmissionError(
			"stale_specification",
			"leaseTtlMs must be 1000..3600000",
		);
	const eligibility = await previewWorkAdmission(db, p);
	if (eligibility.rejection)
		throw new WorkAdmissionError(
			eligibility.rejection.code,
			eligibility.rejection.reason,
		);
	return buildWorkAdmissionStatements(db, p, eligibility);
}

export interface PreparedWorkAdmission {
	id: string;
	expiresAt: string;
	resourceClaims: OrganizationResourceClaim[];
	statements: Parameters<DbQueryClient["batch"]>[0];
}

function buildWorkAdmissionStatements(
	db: DbQueryClient,
	p: EvaluateWorkAdmissionParams,
	eligibility: Eligibility,
): PreparedWorkAdmission & { admissionResultIndex: number } {
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const workEvents = coreTable(db, d1WorkEvents);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const item = eligibility.item;
	const policy = eligibility.approvalPolicy!;
	const policyRequirements = evaluateOrganizationApprovalPolicy({
		policy,
		organizationId: p.orgId,
		subject: "work",
		actionKind: "admission",
		riskLevel: item.riskLevel,
	}).requirements.filter(
		(
			requirement,
		): requirement is typeof requirement & {
			ruleId: string;
			approverType: "user" | "tedi";
			approverId: string;
		} =>
			requirement.ruleId !== null &&
			requirement.approverType !== null &&
			requirement.approverId !== null,
	);
	const proposals = coreTable(db, d1WorkApprovalProposals);
	const decisions = coreTable(db, d1WorkApprovalDecisions);
	const policyFence = and(
		approvalPolicyRevisionFence(db, p.orgId, policy.revision),
		...policyRequirements.map((requirement) =>
			and(
				exists(
					db
						.select({ id: proposals.id })
						.from(proposals)
						.innerJoin(
							decisions,
							and(
								eq(decisions.proposalId, proposals.id),
								eq(decisions.resolvedProposalVersion, proposals.version),
								eq(decisions.decision, "approved"),
								eq(decisions.deciderType, requirement.approverType),
								eq(decisions.deciderId, requirement.approverId),
							),
						)
						.where(
							and(
								eq(proposals.orgId, p.orgId),
								eq(proposals.workItemId, item.id),
								eq(proposals.workItemVersion, item.version),
								eq(proposals.action, "admission"),
								eq(proposals.authorityKey, requirement.key),
								eq(proposals.status, "approved"),
								sql`${proposals.expiresAt}>${p.now}`,
							),
						),
				),
				exists(
					buildActivePrincipalStatement(db, {
						orgId: p.orgId,
						type: requirement.approverType,
						id: requirement.approverId,
					}),
				),
			),
		),
	);
	noteWorkItemChange(p.orgId, p.workItemId);
	const explicitTerms = item.acceptanceContract?.taskContract;
	// Default terms authorize no additional model usage. Owners can allocate it explicitly.
	const terms: TaskContractTerms = explicitTerms ?? {
		version: 2,
		goal: [item.title, item.acceptanceContract?.doneLooksLike, item.description]
			.filter(Boolean)
			.join("\n\n")
			.slice(0, 10_000),
		successCriterion: [{ path: ["completed"], equals: true }],
		budget: { maxTokens: 0, maxCostUsd: 0 },
		remainingDepth: Math.max(
			0,
			WORK_DELEGATION_DEFAULTS.maxDelegationDepth - (item.delegationDepth ?? 0),
		),
		errorAllowance: Math.min(
			19,
			Math.max(
				0,
				(item.maxAttempts ?? WORK_DELEGATION_DEFAULTS.maxAttempts) - 1,
			),
		),
		returnFormat: {
			type: "object",
			properties: { completed: { type: "boolean" } },
			required: ["completed"],
			additionalProperties: false,
		},
		deadline: new Date(
			Math.min(
				Date.parse(p.now) + 24 * 60 * 60 * 1000,
				item.deadline ? Date.parse(item.deadline) : Infinity,
				item.purposeExceptionExpiresAt && item.purposeExceptionExpiresAt > p.now
					? Date.parse(item.purposeExceptionExpiresAt)
					: Infinity,
			),
		).toISOString(),
	};
	const expiresAt = new Date(
		Math.min(
			Date.parse(p.now) + p.leaseTtlMs,
			explicitTerms ? Date.parse(explicitTerms.deadline) : Infinity,
		),
	).toISOString();
	const admissionInsert = db
		.insert(workAdmissions)
		.values({
			id: p.id,
			orgId: p.orgId,
			workItemId: p.workItemId,
			workItemVersion: p.expectedWorkItemVersion,
			admissionSpecRevision: p.expectedAdmissionSpecRevision,
			executorType: p.executorType,
			executorId: p.executorId,
			executorSessionId: p.executorSessionId,
			externalSessionKey: p.externalSessionKey,
			decision: "admitted",
			maxCostMicros: p.maxCostMicros,
			decidedAt: p.now,
			expiresAt: sql`CASE WHEN ${policyFence} THEN ${expiresAt} ELSE NULL END`,
			createdAt: p.now,
		})
		.returning();
	const resourceInserts = chunkForBoundParams(
		eligibility.requirements,
		RESERVATION_ROWS_PER_STATEMENT,
	).map((rows) =>
		db
			.insert(workResourceReservations)
			.values(
				rows.map((r) => ({
					id: crypto.randomUUID(),
					orgId: p.orgId,
					admissionId: p.id,
					workItemId: p.workItemId,
					poolId: r.poolId!,
					poolVersion: r.poolVersion!,
					resourceKey: r.resourceKey,
					quantity: r.quantity,
					state: "active" as const,
					reservedAt: p.now,
					expiresAt,
					version: 1,
				})),
			)
			.returning({ id: workResourceReservations.id }),
	);
	const budgetInserts = chunkForBoundParams(
		eligibility.envelopes,
		RESERVATION_ROWS_PER_STATEMENT,
	).map((rows) =>
		db
			.insert(workBudgetReservations)
			.values(
				rows.map((e) => ({
					id: crypto.randomUUID(),
					orgId: p.orgId,
					admissionId: p.id,
					workItemId: p.workItemId,
					envelopeId: e.id,
					envelopeVersion: e.version,
					amountMicros: e.reservationMicros,
					consumedMicros: null,
					state: "active" as const,
					reservedAt: p.now,
					expiresAt,
					version: 1,
				})),
			)
			.returning({ id: workBudgetReservations.id }),
	);
	const delegationStatements = ownerWorkApprovalStatements(db, item, p.now);
	return {
		id: p.id,
		expiresAt,
		resourceClaims: eligibility.requirements.map((requirement) => ({
			poolId: requirement.poolId!,
			resourceKey: requirement.resourceKey,
			quantity: requirement.quantity,
			capacity: requirement.capacity!,
		})),
		admissionResultIndex: delegationStatements.length,
		statements: [
			...delegationStatements,
			admissionInsert,
			db.insert(workEvents).values({
				id: p.id,
				orgId: p.orgId,
				workItemId: p.workItemId,
				eventType: "admission.task_contract",
				actorType: p.executorType === "human" ? "user" : p.executorType,
				actorId: p.executorId,
				payload: {
					taskContract: terms,
					defaulted: !explicitTerms,
					workVersion: p.expectedWorkItemVersion,
					admissionSpecRevision: p.expectedAdmissionSpecRevision,
				},
				occurredAt: p.now,
			}),
			...resourceInserts,
			...budgetInserts,
		] as const,
	};
}

export function rethrowWorkAdmissionWriteError(error: unknown): never {
	const detail = describeCause(error);
	const gates: Array<[RegExp, WorkAdmissionRejectionCode, string]> = [
		[
			/NOT NULL constraint failed: work_admissions.expires_at/i,
			"approval_blocked",
			"Approval policy or a named decision changed before admission",
		],
		[
			/budget (?:exhausted|reservation (?:missing|does not match))/i,
			"budget_blocked",
			"Budget reservation is no longer available",
		],
		[
			/resource (?:capacity exhausted|reservation (?:missing|does not match))/i,
			"resource_blocked",
			"Resource reservation is no longer available",
		],
		[
			/work already running|uniq_work_attempt_active|work_attempts.org_id, work_attempts.work_item_id/i,
			"already_running",
			"An active Attempt already owns this Work Item",
		],
		[
			/dependency blocked/i,
			"dependencies_blocked",
			"A blocking dependency is no longer complete",
		],
		[
			/capability (?:missing|revoked)/i,
			"capability_blocked",
			"Executor capability is no longer available",
		],
		[
			/approval (?:missing|expired|revoked)/i,
			"approval_blocked",
			"Required approval is no longer valid",
		],
		[
			/stale admission|admission receipt is not current|active admission|expired admission|inactive .*executor|NOT NULL constraint failed: work_events.org_id/i,
			"stale_specification",
			"Work or executor eligibility changed before Attempt start",
		],
		[
			// The Attempt guard trigger aborts a handed-in Work Item, or a Check
			// started by the session that handed in the result. That is a refusal
			// the caller can act on, not a server fault.
			/waiting on independent review/i,
			"evaluation_required",
			"Work is waiting on independent review; a fresh session must run the check",
		],
		[
			/facts exceed admission cap/i,
			"evaluation_required",
			"Admission facts exceed the evaluation limit",
		],
	];
	for (const [pattern, code, reason] of gates)
		if (pattern.test(detail)) throw new WorkAdmissionError(code, reason);
	throw error;
}

function describeCause(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth += 1) {
		parts.push(current.message);
		current = current.cause;
	}
	return parts.join(" | ");
}
/** Read Deck admission summaries without a separate round trip per approval. */
export async function getWorkAdmissionSpecifications(
	db: DbQueryClient,
	p: { orgId: string; workItemIds: string[] },
) {
	const workItems = coreTable(db, d1WorkItems);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const result = new Map<
		string,
		Awaited<ReturnType<typeof getWorkAdmissionSpecification>>
	>();
	for (const ids of chunkForBoundParams([...new Set(p.workItemIds)], 50)) {
		const rows = await db
			.select({
				workItemId: workItems.id,
				workItemVersion: workItems.version,
				admissionSpecRevision: workItems.admissionSpecRevision,
				resourceKey: workResourceRequirements.resourceKey,
				quantity: workResourceRequirements.quantity,
				limitMicros: workBudgetEnvelopes.limitMicros,
				reservationMicros: workBudgetEnvelopes.reservationMicros,
			})
			.from(workItems)
			.leftJoin(
				workResourceRequirements,
				and(
					eq(workResourceRequirements.orgId, workItems.orgId),
					eq(workResourceRequirements.workItemId, workItems.id),
				),
			)
			.leftJoin(
				workBudgetEnvelopes,
				and(
					eq(workBudgetEnvelopes.orgId, workItems.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, workItems.id),
					eq(workBudgetEnvelopes.automatic, false),
				),
			)
			.where(and(eq(workItems.orgId, p.orgId), anyIds(db, workItems.id, ids)))
			.orderBy(workItems.id, workResourceRequirements.resourceKey);
		for (const row of rows) {
			let specification = result.get(row.workItemId);
			if (!specification) {
				specification = {
					workItemId: row.workItemId,
					workItemVersion: row.workItemVersion,
					admissionSpecRevision: row.admissionSpecRevision,
					resources: [],
					budget:
						row.limitMicros === null
							? null
							: {
									limitMicros: row.limitMicros,
									reservationMicros: row.reservationMicros!,
								},
				};
				result.set(row.workItemId, specification);
			}
			if (row.resourceKey !== null)
				specification.resources.push({
					resourceKey: row.resourceKey,
					quantity: row.quantity!,
				});
		}
	}
	return result;
}

export async function getWorkAdmissionSpecification(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string },
) {
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const item = await requireWorkItem(db, p.orgId, p.workItemId);
	const [resources, budgets] = await Promise.all([
		db
			.select({
				resourceKey: workResourceRequirements.resourceKey,
				quantity: workResourceRequirements.quantity,
			})
			.from(workResourceRequirements)
			.where(
				and(
					eq(workResourceRequirements.orgId, p.orgId),
					eq(workResourceRequirements.workItemId, p.workItemId),
				),
			)
			.orderBy(workResourceRequirements.resourceKey),
		db
			.select()
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, p.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, p.workItemId),
					eq(workBudgetEnvelopes.automatic, false),
				),
			)
			.limit(1),
	]);
	const budget = budgets[0];
	return {
		workItemId: p.workItemId,
		workItemVersion: item.version,
		admissionSpecRevision: item.admissionSpecRevision,
		resources,
		budget: budget
			? {
					limitMicros: budget.limitMicros,
					reservationMicros: budget.reservationMicros,
				}
			: null,
	};
}

export async function replaceWorkAdmissionSpecification(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		expectedWorkItemVersion: number;
		expectedAdmissionSpecRevision: string;
		specification: {
			resources: Array<{ resourceKey: string; quantity: number }>;
			budget: { limitMicros: number; reservationMicros: number } | null;
		};
		now: string;
	},
) {
	const workResourcePools = coreTable(db, d1WorkResourcePools);
	const workItems = coreTable(db, d1WorkItems);
	const workResourceRequirements = coreTable(db, d1WorkResourceRequirements);
	const workBudgetEnvelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const duplicate = new Set<string>();
	for (const resource of p.specification.resources) {
		if (duplicate.has(resource.resourceKey))
			throw new WorkControlError(
				"CONFLICT",
				`Duplicate resource ${resource.resourceKey}`,
			);
		duplicate.add(resource.resourceKey);
	}
	const requestedKeys = [...duplicate];
	const registered = new Set<string>();
	// D1 binds at most 100 parameters per statement; keep each chunk well under.
	for (let i = 0; i < requestedKeys.length; i += 50) {
		const chunk = requestedKeys.slice(i, i + 50);
		const pools = await db
			.select({ resourceKey: workResourcePools.resourceKey })
			.from(workResourcePools)
			.where(
				and(
					eq(workResourcePools.orgId, p.orgId),
					eq(workResourcePools.enabled, true),
					anyIds(db, workResourcePools.resourceKey, chunk),
				),
			)
			.limit(chunk.length);
		for (const pool of pools) registered.add(pool.resourceKey);
	}
	const missing = requestedKeys.filter((key) => !registered.has(key));
	if (missing.length > 0) throw new WorkAdmissionSpecificationError(missing);
	const prior = await requireWorkItem(db, p.orgId, p.workItemId);
	if (
		prior.version !== p.expectedWorkItemVersion ||
		prior.admissionSpecRevision !== p.expectedAdmissionSpecRevision
	)
		throw new WorkControlError("CONFLICT", "Admission specification changed");
	const currentSpec = sql`EXISTS (SELECT 1 FROM work_items spec_item WHERE spec_item.org_id=${p.orgId} AND spec_item.id=${p.workItemId} AND spec_item.version=${p.expectedWorkItemVersion} AND spec_item.admission_spec_revision=${p.expectedAdmissionSpecRevision})`;
	const deleteRequirements = db
		.delete(workResourceRequirements)
		.where(
			and(
				eq(workResourceRequirements.orgId, p.orgId),
				eq(workResourceRequirements.workItemId, p.workItemId),
				currentSpec,
			),
		);
	// Keep a row for an unavailable pool: its NULL resource key violates the
	// requirement constraint and rolls back this entire batch, including deletion.
	const inserts = p.specification.resources.map((resource) =>
		db.insert(workResourceRequirements).select(
			db
				.select({
					orgId: workItems.orgId,
					workItemId: workItems.id,
					resourceKey: workResourcePools.resourceKey,
					quantity: sql<number>`${resource.quantity}`.as("quantity"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
					updatedAt: sql<string>`${p.now}`.as("updated_at"),
				})
				.from(workItems)
				.leftJoin(
					workResourcePools,
					and(
						eq(workResourcePools.orgId, workItems.orgId),
						eq(workResourcePools.resourceKey, resource.resourceKey),
						eq(workResourcePools.enabled, true),
					),
				)
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.id, p.workItemId),
						eq(workItems.version, p.expectedWorkItemVersion),
						eq(
							workItems.admissionSpecRevision,
							p.expectedAdmissionSpecRevision,
						),
					),
				),
		),
	);
	const existingBudget = (
		await db
			.select()
			.from(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.orgId, p.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, p.workItemId),
				),
			)
			.limit(1)
	)[0];
	let budgetMutation;
	if (p.specification.budget) {
		budgetMutation = existingBudget
			? db
					.update(workBudgetEnvelopes)
					.set({
						limitMicros: p.specification.budget.limitMicros,
						reservationMicros: p.specification.budget.reservationMicros,
						enabled: true,
						mode:
							existingBudget.currency === "USD" ? "alert" : existingBudget.mode,
						automatic: false,
						updatedAt: p.now,
						version: sql`${workBudgetEnvelopes.version}+1`,
					})
					.where(
						and(
							eq(workBudgetEnvelopes.id, existingBudget.id),
							eq(workBudgetEnvelopes.version, existingBudget.version),
							currentSpec,
						),
					)
			: db.insert(workBudgetEnvelopes).select(
					db
						.select({
							id: sql<string>`${crypto.randomUUID()}`.as("id"),
							orgId: workItems.orgId,
							scopeType: sql<"work_item">`'work_item'`.as("scope_type"),
							scopeId: workItems.id,
							limitMicros:
								sql<number>`${p.specification.budget.limitMicros}`.as(
									"limit_micros",
								),
							reservationMicros:
								sql<number>`${p.specification.budget.reservationMicros}`.as(
									"reservation_micros",
								),
							currency: sql<"USD">`'USD'`.as("currency"),
							mode: sql<"alert">`'alert'`.as("mode"),
							enabled: booleanValue(db, true).as("enabled"),
							createdAt: sql<string>`${p.now}`.as("created_at"),
							updatedAt: sql<null>`NULL`.as("updated_at"),
							version: sql<number>`1`.as("version"),
						})
						.from(workItems)
						.where(
							and(
								eq(workItems.orgId, p.orgId),
								eq(workItems.id, p.workItemId),
								eq(workItems.version, p.expectedWorkItemVersion),
								eq(
									workItems.admissionSpecRevision,
									p.expectedAdmissionSpecRevision,
								),
							),
						),
				);
	} else
		budgetMutation = db
			.delete(workBudgetEnvelopes)
			.where(
				and(
					eq(workBudgetEnvelopes.automatic, false),
					eq(workBudgetEnvelopes.orgId, p.orgId),
					eq(workBudgetEnvelopes.scopeType, "work_item"),
					eq(workBudgetEnvelopes.scopeId, p.workItemId),
					currentSpec,
				),
			);
	const bump = db
		.update(workItems)
		.set({
			admissionSpecRevision:
				coreStore(db) === "postgres"
					? sql`gen_random_uuid()::text`
					: sql`lower(hex(randomblob(16)))`,
			updatedAt: p.now,
			version: sql`${workItems.version}+1`,
		})
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.id, p.workItemId),
				eq(workItems.version, p.expectedWorkItemVersion),
				eq(workItems.admissionSpecRevision, p.expectedAdmissionSpecRevision),
			),
		)
		.returning({ id: workItems.id });
	try {
		const results = await db.batch([
			deleteRequirements,
			...inserts,
			budgetMutation,
			bump,
		]);
		const bumped = results.at(-1) as Array<{ id: string }>;
		if (!bumped[0]) throw new Error("stale");
	} catch {
		throw new WorkControlError(
			"CONFLICT",
			"Admission specification lost its update race or references an unavailable pool",
		);
	}
	return getWorkAdmissionSpecification(db, {
		orgId: p.orgId,
		workItemId: p.workItemId,
	});
}
