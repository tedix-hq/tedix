import {
	capabilityKeys,
	findMissingCapability,
} from "@tedix/api-contract/utils/capability-match";
import {
	evaluateWorkAdmissionApprovals,
	evaluateWorkAdmissionEligibility,
	independentWorkApprovals,
	secondRiskApprovalDetail,
} from "./admission-approval-policy";
import { workAttemptLimitReason } from "./attempt-limit";
import { WAITING_FOR_CHILDREN_DETAIL } from "./dependency-readiness";
import { HUMAN_WAIT_DETAIL } from "./human-wait";
import { hasActivePurposeContext } from "./purpose";
import type { WorkItemReadinessGate } from "./readiness";
import { notBeforeDetail, reroutedDetail } from "./readiness-details";
import type { ReadinessFacts } from "./readiness-evaluate";

export function evaluateReadinessRules(
	facts: ReadinessFacts,
	{
		accepted,
		notBefore,
		resultHold,
		scheduledReviewWait,
	}: {
		accepted: boolean;
		notBefore?: string;
		resultHold?: string;
		scheduledReviewWait?: string;
	},
) {
	const {
		item,
		derivedAt,
		activeAttemptId,
		blockingDependencyId,
		hasBudgetEnvelope,
		hasResourceRequirement,
	} = facts;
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
			evaluation:
				facts.runLimit || facts.spentCreditBudget
					? "failed"
					: !hasBudgetEnvelope
						? "passed"
						: facts.budgetAdmissible === undefined
							? "unknown"
							: facts.budgetAdmissible
								? "passed"
								: "failed",
			detail: facts.runLimit
				? facts.runLimit.detail
				: facts.spentCreditBudget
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
			evaluation:
				scheduledReviewWait || notBefore || facts.deferralWait
					? "failed"
					: "passed",
			detail:
				scheduledReviewWait ??
				(notBefore
					? notBeforeDetail(notBefore)
					: (facts.deferralWait ??
						(item.startAt
							? `Start date ${item.startAt} has passed`
							: "No start date"))),
		},
	];
	return { eligibility, gates, secondRiskApproval };
}
