import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import type { WorkItemReadiness } from "../../schema/work-item-enums";
import type { WorkItem } from "../../schema/work-items";
import {
	evaluateWorkAdmissionApprovals,
	evaluateWorkAdmissionEligibility,
	independentWorkApprovals,
	secondRiskApprovalDetail,
	type WorkAdmissionApprovalDecision,
} from "./admission-approval-policy";
import { workAttemptLimitReason } from "./attempt-limit";
import { WAITING_FOR_CHILDREN_DETAIL } from "./dependency-readiness";
import { workReviewWaitDetail } from "./hand-in";
import { HUMAN_WAIT_DETAIL } from "./human-wait";
import { hasActivePurposeContext } from "./purpose";
import type {
	WorkItemReadinessGate,
	WorkItemReadinessReason,
	WorkItemReadinessResult,
} from "./readiness";
import {
	laneResultHold,
	notBeforeDetail,
	reroutedDetail,
	workHeldDispatchDetail,
	workNotBefore,
} from "./readiness-details";

export interface ReadinessFacts {
	reassignmentWait?: string | null;
	approvalPolicy: OrganizationApprovalPolicy;
	humanWait: boolean;
	runBlockWait?: string | null;
	deferralWait?: string;
	contractRefusal?: string;
	item: WorkItem;
	ownerDelegated: boolean;
	attemptLimitAvailable: boolean;
	latestTaskFailureId?: string | null;
	/** The landed, unconfirmed Attempt that keeps this Work off runner lists. */
	unverifiedLandingAttemptId?: string | null;
	/** This Work version already has a settled successful result. */
	settledResult?: boolean;
	inheritedAuthority?: boolean;
	derivedAt: string;
	activeAttemptId?: string;
	reviewExecutorId?: string;
	/** The open independent Check of this Work and what its run blocker waits for. */
	openCheck?: { id: string; wait?: string };
	blockingDependencyId?: string;
	waitsForChildren: boolean;
	hasResourceRequirement: boolean;
	hasBudgetEnvelope: boolean;
	availableCapabilities?: string[];
	approvalReceipts?: readonly WorkAdmissionApprovalDecision[];
	/** The people whose own agents run this Work; their approvals do not admit it. */
	runnerOwnerIds?: readonly string[];
	budgetAdmissible?: boolean;
	/** A stop-mode credit budget of this Work that is used up. */
	spentCreditBudget?: { scopeType: string; scopeId: string } | null;
	resourcesAvailable?: boolean;
}

export function evaluateWorkItemReadiness(
	facts: ReadinessFacts,
): WorkItemReadinessResult {
	const {
		item,
		derivedAt,
		activeAttemptId,
		blockingDependencyId,
		hasBudgetEnvelope,
		hasResourceRequirement,
	} = facts;
	const terminal =
			item.disposition === "completed" || item.disposition === "cancelled",
		accepted = item.disposition === "accepted";
	const notBefore = workNotBefore(item, derivedAt);
	const resultHold = accepted ? laneResultHold(facts) : undefined;
	const missingCapability =
		facts.availableCapabilities === undefined
			? undefined
			: findMissingCapability(
					item.requiredCapabilities,
					capabilityKeys(facts.availableCapabilities),
				);
	// Count approvals as the assigned runner's admission does.
	const approvalReceipts =
		facts.approvalReceipts &&
		independentWorkApprovals(
			item,
			facts.approvalReceipts,
			{
				type:
					item.executorType === "human" ? "user" : (item.executorType ?? ""),
				id: item.executorId ?? "",
				ownerUserIds: facts.runnerOwnerIds ?? [],
			},
			facts.ownerDelegated,
		);
	const approvalEvaluation =
		approvalReceipts === undefined &&
		!facts.inheritedAuthority &&
		!facts.ownerDelegated
			? undefined
			: evaluateWorkAdmissionApprovals(
					item,
					approvalReceipts ?? [],
					facts.inheritedAuthority || facts.ownerDelegated,
					facts.approvalPolicy,
				);
	const missingAuthority = approvalEvaluation?.missingAuthorities.find(
		(value) => !value.startsWith("risk:"),
	);
	const needsApproval =
			item.requiredAuthorities.length > 0 ||
			facts.approvalPolicy.rules.some((rule) => rule.subject !== "runtime"),
		elevatedRisk = item.riskLevel === "high" || item.riskLevel === "critical";
	const missingRiskApproval = elevatedRisk
		? approvalEvaluation?.missingAuthorities.includes(`risk:${item.riskLevel}`)
		: false;
	// The risk approval exists, but only from the person whose agents run it.
	const secondRiskApproval =
		missingRiskApproval &&
		approvalReceipts !== undefined &&
		!evaluateWorkAdmissionApprovals(
			item,
			facts.approvalReceipts ?? [],
			facts.inheritedAuthority || facts.ownerDelegated,
			facts.approvalPolicy,
		).missingAuthorities.includes(`risk:${item.riskLevel}`);
	const eligibility = evaluateWorkAdmissionEligibility(item, {
		purposeActive: hasActivePurposeContext(
			item,
			derivedAt,
			facts.ownerDelegated,
		),
		activeAttemptId: activeAttemptId ?? null,
		blockingDependencyId: blockingDependencyId ?? null,
		missingCapability:
			facts.availableCapabilities === undefined &&
			item.requiredCapabilities.length
				? undefined
				: (missingCapability ?? null),
		approval:
			needsApproval || elevatedRisk
				? approvalEvaluation
				: evaluateWorkAdmissionApprovals(item, [], false, facts.approvalPolicy),
		blockedResourceKey: !hasResourceRequirement
			? null
			: facts.resourcesAvailable === undefined
				? undefined
				: facts.resourcesAvailable
					? null
					: "required",
		budgetBlocked: facts.spentCreditBudget
			? true
			: !hasBudgetEnvelope
				? false
				: facts.budgetAdmissible === undefined
					? undefined
					: !facts.budgetAdmissible,
	});
	const gates: WorkItemReadinessGate[] = [
		{
			gate: "task_contract",
			evaluation: facts.contractRefusal ? "failed" : "passed",
			detail: facts.contractRefusal ?? "Task contract permits admission",
		},
		{
			gate: "disposition",
			evaluation: accepted ? "passed" : "failed",
			detail: accepted
				? "Work Item is accepted"
				: `Disposition is ${item.disposition}`,
		},
		{
			gate: "purpose",
			evaluation: hasActivePurposeContext(item, derivedAt, facts.ownerDelegated)
				? "passed"
				: "failed",
			detail: facts.ownerDelegated
				? "The owner delegated this Work specification"
				: hasActivePurposeContext(item, derivedAt)
					? "Work Item purpose context is active"
					: "Work Item purpose context is missing or expired",
		},
		{
			gate: "dependencies",
			evaluation:
				facts.waitsForChildren || blockingDependencyId || facts.humanWait
					? "failed"
					: "passed",
			detail: facts.waitsForChildren
				? WAITING_FOR_CHILDREN_DETAIL
				: facts.humanWait
					? HUMAN_WAIT_DETAIL
					: blockingDependencyId
						? `Blocked by ${blockingDependencyId}`
						: "No non-terminal blocking dependency",
		},
		{
			gate: "capabilities",
			evaluation:
				item.requiredCapabilities.length === 0
					? "passed"
					: facts.availableCapabilities === undefined
						? "unknown"
						: missingCapability
							? "failed"
							: "passed",
			detail:
				item.requiredCapabilities.length === 0
					? "No capabilities required"
					: facts.availableCapabilities === undefined
						? "Executor capabilities were not supplied"
						: missingCapability
							? `Missing capability ${missingCapability}`
							: "Required capabilities are available",
		},
		{
			gate: "approvals",
			evaluation: !needsApproval
				? "passed"
				: approvalEvaluation === undefined
					? "unknown"
					: missingAuthority
						? "failed"
						: "passed",
			detail: !needsApproval
				? "No explicit authorities required"
				: approvalEvaluation === undefined
					? "Approval receipts were not supplied"
					: missingAuthority
						? `Missing authority ${missingAuthority}`
						: "Required approvals are present",
		},
		{
			gate: "risk",
			evaluation: !elevatedRisk
				? "passed"
				: approvalEvaluation === undefined
					? "unknown"
					: missingRiskApproval
						? "failed"
						: "passed",
			detail: !elevatedRisk
				? `Risk level ${item.riskLevel} needs no elevated approval`
				: approvalEvaluation === undefined
					? `Risk approval for ${item.riskLevel} was not evaluated`
					: secondRiskApproval
						? secondRiskApprovalDetail(item.riskLevel)
						: missingRiskApproval
							? `Risk ${item.riskLevel} is unapproved`
							: `Risk ${item.riskLevel} was approved`,
		},
		{
			gate: "budget",
			evaluation: facts.spentCreditBudget
				? "failed"
				: !hasBudgetEnvelope
					? "passed"
					: facts.budgetAdmissible === undefined
						? "unknown"
						: facts.budgetAdmissible
							? "passed"
							: "failed",
			detail: facts.spentCreditBudget
				? `The ${facts.spentCreditBudget.scopeType.replace("_", " ")} credit budget is used up; raise its limit to continue`
				: !hasBudgetEnvelope
					? "No credit budget is used up and no per-Attempt budget applies"
					: facts.budgetAdmissible === undefined
						? "Applicable budget envelope was not evaluated"
						: facts.budgetAdmissible
							? "Budget is admissible"
							: "Budget is inadmissible",
		},
		{
			gate: "resources",
			evaluation: !hasResourceRequirement
				? "passed"
				: facts.resourcesAvailable === undefined
					? "unknown"
					: facts.resourcesAvailable
						? "passed"
						: "failed",
			detail: !hasResourceRequirement
				? "No resources required"
				: facts.resourcesAvailable === undefined
					? "Required resources were not evaluated"
					: facts.resourcesAvailable
						? "Resources are available"
						: "Resources are unavailable",
		},
		{
			gate: "attempt",
			evaluation:
				activeAttemptId || !facts.attemptLimitAvailable || resultHold
					? "failed"
					: "passed",
			detail: activeAttemptId
				? `Active attempt ${activeAttemptId}`
				: !facts.attemptLimitAvailable
					? workAttemptLimitReason(item, facts.latestTaskFailureId)
					: (resultHold ?? reroutedDetail(item) ?? "No active attempt"),
		},
		{
			gate: "not_before",
			evaluation: notBefore || facts.deferralWait ? "failed" : "passed",
			detail: notBefore
				? notBeforeDetail(notBefore)
				: (facts.deferralWait ??
					(item.startAt
						? `Start date ${item.startAt} has passed`
						: "No start date")),
		},
	];
	const reviewWait = workReviewWaitDetail(
		item,
		facts.reviewExecutorId,
		facts.openCheck?.wait,
	);
	let state: WorkItemReadiness = "ready",
		detail: string | undefined,
		listReason: string | undefined;
	if (terminal) {
		state = "terminal";
		detail = `Disposition is ${item.disposition}`;
	} else if (!accepted) {
		state = "not_accepted";
		detail = "WorkSpec has not been accepted";
	} else if (item.dispatchState === "held") {
		state = "evaluation_required";
		detail = workHeldDispatchDetail(item, reviewWait);
		listReason = reviewWait ? "waiting_for_review" : "held";
	} else if (reviewWait) {
		state = "evaluation_required";
		detail = reviewWait;
		listReason = "waiting_for_review";
	} else if (facts.waitsForChildren && !activeAttemptId) {
		state = "dependencies_blocked";
		detail = WAITING_FOR_CHILDREN_DETAIL;
	} else if (facts.contractRefusal) {
		state = "task_contract_blocked";
		detail = facts.contractRefusal;
	} else if (resultHold) {
		state = "evaluation_required";
		detail = resultHold;
	} else if (!facts.attemptLimitAvailable) {
		state = "evaluation_required";
		detail = workAttemptLimitReason(item, facts.latestTaskFailureId);
		listReason = "failure_limit";
	} else if (!eligibility.eligible) {
		state = eligibility.blocker!;
		detail =
			state === "approval_blocked" &&
			secondRiskApproval &&
			eligibility.detail === `Missing approval risk:${item.riskLevel}`
				? secondRiskApprovalDetail(item.riskLevel)
				: eligibility.detail!;
	} else if (facts.humanWait) {
		state = "evaluation_required";
		detail = HUMAN_WAIT_DETAIL;
		listReason = "waiting_for_person";
	} else if (notBefore || facts.deferralWait) {
		state = "not_before";
		detail = notBefore ? notBeforeDetail(notBefore) : facts.deferralWait;
		if (!notBefore) {
			const block = item.metadata?.runBlock;
			listReason = facts.runBlockWait
				? isRecord(block) && block.kind === "capability"
					? "waiting_for_executor"
					: "run_blocked"
				: "deferred";
		}
	}
	const reasons: WorkItemReadinessReason[] =
		state === "ready" ? [] : [{ code: state, detail: detail! }];
	// The open Check is the one source of truth for verifying: the Work itself
	// is never run again to verify it.
	const check = accepted && item.handedInAt ? facts.openCheck : undefined;
	if (check) {
		const holder = facts.reviewExecutorId;
		reasons.unshift({
			code: "landed_verifying",
			detail: holder
				? `Landed, verifying. Held by ${holder} on Check ${check.id}.`
				: check.wait
					? `Landed, verifying. Check ${check.id}: ${check.wait}.`
					: `Landed, verifying. Waiting for its independent Check ${check.id}.`,
		});
		return {
			workItemId: item.id,
			state: "landed_verifying",
			ready: false,
			listReason: "waiting_for_check",
			...(facts.reassignmentWait && {
				reassignmentWait: facts.reassignmentWait,
			}),
			reasons,
			derivedAt,
			gates,
		};
	}
	return {
		workItemId: item.id,
		state,
		ready: state === "ready",
		...(facts.reassignmentWait && { reassignmentWait: facts.reassignmentWait }),
		listReason,
		...(listReason === "failure_limit" ? { attemptLimitReached: true } : {}),
		reasons,
		derivedAt,
		gates,
	};
}
