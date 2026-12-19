import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import { findSpentCreditBudget } from "./budgets";
import { workDelegationAncestors } from "./child-delegation-tree";
import {
	laneResourceKeys,
	type LaneExecutionPolicy,
} from "@tedix/api-contract/schemas/lane-execution";
import { and } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	evaluateWorkAdmissionApprovals,
	independentWorkApprovals,
	isRunnerOwnerDecision,
	secondRiskApprovalDetail,
} from "./admission-approval-policy";
import {
	WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
	type Eligibility,
	type PreviewWorkAdmissionParams,
	type Checked,
} from "./admissions";
import { buildApplicableEnvelopesStatement } from "./admission-statements";
import { isDispatchedLane, type Subject } from "./admission-subject";

/** Running attempt, tool approval wait, dependency, capability and approval checks. */
export function checkAuthority(
	p: PreviewWorkAdmissionParams,
	item: Subject,
	approvalPolicy: OrganizationApprovalPolicy,
	inheritedAuthority: boolean,
): Checked<{
	independentApprovals: ReturnType<typeof independentWorkApprovals>;
}> {
	const empty = { item, requirements: [], envelopes: [] };
	if (item.runningAttemptId)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "already_running",
					reason: "An active attempt already owns this Work Item",
				},
			},
		};
	const approvalWait = item.approvalWait[0];
	if (approvalWait)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "approval_blocked",
					reason: `Waiting for exact-call approval ${approvalWait.id}`,
				},
			},
		};
	if (item.blockingRelationId)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "dependencies_blocked",
					reason: "A blocking dependency is non-terminal",
				},
			},
		};
	const links = item.links;
	const missing = findMissingCapability(
		item.requiredCapabilities,
		capabilityKeys(links.flatMap((x) => [x.slug, x.id])),
	);
	if (missing)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "capability_blocked",
					reason: `Executor lacks capability ${missing}`,
				},
			},
		};
	const approvals = item.approvals;
	// An approval counts only from a second party: not the executor itself
	// (such as a designated approval tedi admitting its own run), and not the
	// owner whose owner-host agent then executes the Work.
	const ownerDelegated = Boolean(item.ownerDelegated);
	const runnerOwnerIds =
		p.executorType === "external_agent" && item.executorOwnerUserId
			? [item.executorOwnerUserId]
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
			refusal: {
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
			},
		};
	return { independentApprovals };
}

/** Resource requirements must fit the authoritative cap and every pool's capacity. */
export function checkRequirements(
	item: Subject,
): Checked<{ requirements: Eligibility["requirements"] }> {
	const empty = { item, requirements: [], envelopes: [] };
	const requirementFacts = {
		rows: item.requirements.slice(0, WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP),
		truncated:
			item.requirements.length > WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
	};
	if (requirementFacts.truncated)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: `Resource requirements exceed the authoritative admission cap of ${WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP}`,
				},
			},
		};
	const requirements = requirementFacts.rows;
	const blockedResource = requirements.find(
		(x) =>
			!x.poolId || x.capacity === null || x.reserved + x.quantity > x.capacity,
	);
	if (blockedResource)
		return {
			refusal: {
				item,
				requirements,
				envelopes: [],
				rejection: {
					code: "resource_blocked",
					reason: `Resource ${blockedResource.resourceKey} lacks capacity`,
				},
			},
		};
	return { requirements };
}

/** Applicable budget envelopes must fit the authoritative cap. */
export async function checkEnvelopes(
	db: DbQueryClient,
	p: PreviewWorkAdmissionParams,
	item: Subject,
	ancestors: Awaited<ReturnType<typeof workDelegationAncestors>>,
): Promise<Checked<{ envelopes: Eligibility["envelopes"] }>> {
	const empty = { item, requirements: [], envelopes: [] };
	const envelopeRows = item.metadata?.childDelegation
		? await buildApplicableEnvelopesStatement(db, {
				orgId: p.orgId,
				workItemId: p.workItemId,
				projectId: item.projectId,
				ancestorIds: ancestors.slice(1).map((node) => node.id),
				at: p.now,
			})
		: item.envelopes;
	const envelopeFacts = {
		rows: envelopeRows.slice(0, WORK_ADMISSION_BUDGET_ENVELOPE_CAP),
		truncated: envelopeRows.length > WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	};
	if (envelopeFacts.truncated)
		return {
			refusal: {
				...empty,
				rejection: {
					code: "evaluation_required",
					reason: `Applicable budget envelopes exceed the authoritative admission cap of ${WORK_ADMISSION_BUDGET_ENVELOPE_CAP}`,
				},
			},
		};
	return { envelopes: envelopeFacts.rows };
}

/** The lane's maker pool, executor pricing, retry budget and reservations. */
export function checkLanePolicy(
	p: PreviewWorkAdmissionParams,
	item: Subject,
	lane: { policy?: LaneExecutionPolicy },
	requirements: Eligibility["requirements"],
	envelopes: Eligibility["envelopes"],
): Eligibility | undefined {
	const dispatchedLane = isDispatchedLane(item);
	if (lane.policy) {
		const reject = (reason: string): Eligibility => ({
			item,
			requirements,
			envelopes,
			rejection: { code: "evaluation_required", reason },
		});
		const policy = lane.policy;
		const makerPool =
			item.makerCapacity === null
				? undefined
				: { capacity: item.makerCapacity };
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
		const verdict = item.laneVerdict;
		if (verdict && !dispatchedLane)
			return reject(
				"Lane verdict stands for this Work revision; revise the Work before retrying",
			);
		if (item.laneUsed >= policy.maxAttempts + item.laneGranted)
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
	return undefined;
}

/** Stop-mode budgets and spent credit budgets. */
export async function checkBudgets(
	db: DbQueryClient,
	item: Subject,
	requirements: Eligibility["requirements"],
	envelopes: Eligibility["envelopes"],
): Promise<Eligibility | undefined> {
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
	const spentCredits = item.hasSpentCredits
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
	return undefined;
}
