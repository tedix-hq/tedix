import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { OrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import type { WorkItemReadiness } from "../../schema/work-item-enums";
import type { WorkItem } from "../../schema/work-items";
import type { workInteractions } from "../../schema-pg/tables/work-interactions";
import { CHECK_ANCESTRY_DEPTH_DETAIL } from "./admission-statements";
import {
	secondRiskApprovalDetail,
	type WorkAdmissionApprovalDecision,
} from "./admission-approval-policy";
import { workAttemptLimitReason } from "./attempt-limit";
import type { RunLimitUsage } from "./child-delegation-tree";
import { WAITING_FOR_CHILDREN_DETAIL } from "./dependency-readiness";
import { workReviewWaitDetail } from "./hand-in";
import { HUMAN_WAIT_DETAIL } from "./human-wait";
import type {
	WorkItemReadinessReason,
	WorkItemReadinessResult,
} from "./readiness";
import {
	laneResultHold,
	notBeforeDetail,
	workHeldDispatchDetail,
	workNotBefore,
} from "./readiness-details";
import { evaluateReadinessRules } from "./readiness-rules";

export interface ReadinessFacts {
	reassignmentWait?: string | null;
	approvalPolicy: OrganizationApprovalPolicy;
	humanWait: boolean;
	runBlockWait?: string | null;
	checkRequestTarget?:
		| (typeof workInteractions.$inferSelect)["targetType"]
		| null;
	deferralWait?: string;
	contractRefusal?: string;
	checkDepthBlocked?: boolean;
	item: WorkItem;
	ownerDelegated: boolean;
	attemptLimitAvailable: boolean;
	/** The reached run limit this Work shares with its delegation tree. */
	runLimit?: (RunLimitUsage & { detail: string }) | null;
	latestTaskFailureId?: string | null;
	/** The landed, unconfirmed Attempt that keeps this Work off runner lists. */
	unverifiedLandingAttemptId?: string | null;
	/** This Work version already has a settled successful result. */
	settledResult?: boolean;
	inheritedAuthority?: boolean;
	derivedAt: string;
	activeAttemptId?: string;
	reviewExecutorId?: string;
	/** The Check or Fix the hand-in points to. */
	reviewStep?: { id: string } & NonNullable<
		Parameters<typeof workReviewWaitDetail>[2]
	>;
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
	const { item, derivedAt, activeAttemptId } = facts;
	const terminal =
			item.disposition === "completed" || item.disposition === "cancelled",
		accepted = item.disposition === "accepted";
	const notBefore = workNotBefore(item, derivedAt);
	const resultHold = accepted ? laneResultHold(facts) : undefined;
	const reviewWait = workReviewWaitDetail(
		item,
		facts.reviewExecutorId,
		facts.reviewStep,
	);
	const scheduledReviewWait = facts.reviewStep?.startAt
		? reviewWait
		: undefined;
	const { eligibility, gates, secondRiskApproval } = evaluateReadinessRules(
		facts,
		{ accepted, notBefore, resultHold, scheduledReviewWait },
	);
	let state: WorkItemReadiness = "ready",
		detail: string | undefined,
		listReason: string | undefined,
		runLimit: WorkItemReadinessResult["runLimit"];
	if (terminal) {
		state = "terminal";
		detail = `Disposition is ${item.disposition}`;
	} else if (!accepted) {
		state = "not_accepted";
		detail = "WorkSpec has not been accepted";
	} else if (scheduledReviewWait) {
		state = "not_before";
		detail = scheduledReviewWait;
		listReason = "deferred";
	} else if (item.dispatchState === "held") {
		state = "evaluation_required";
		detail = workHeldDispatchDetail(item, reviewWait);
		listReason = reviewWait ? "waiting_for_review" : "held";
	} else if (reviewWait) {
		state = "evaluation_required";
		detail = reviewWait;
		listReason = "waiting_for_review";
	} else if (facts.checkDepthBlocked && !activeAttemptId) {
		state = "evaluation_required";
		detail = CHECK_ANCESTRY_DEPTH_DETAIL;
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
	} else if (facts.runLimit && !activeAttemptId) {
		state = "budget_blocked";
		detail = facts.runLimit.detail;
		runLimit = {
			workItemVersion: item.version,
			used: facts.runLimit.used,
			limit: facts.runLimit.limit,
		};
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
		detail =
			(facts.checkRequestTarget === "user" ? facts.runBlockWait : null) ??
			HUMAN_WAIT_DETAIL;
		listReason = "waiting_for_person";
	} else if (notBefore || facts.deferralWait) {
		state = "not_before";
		detail = notBefore ? notBeforeDetail(notBefore) : facts.deferralWait;
		if (!notBefore) {
			const block = item.metadata?.runBlock;
			if (!facts.runBlockWait) listReason = "deferred";
			else if (facts.checkRequestTarget)
				listReason =
					facts.checkRequestTarget === "user"
						? "waiting_for_person"
						: "waiting_for_agent";
			else if (isRecord(block) && block.kind === "capability")
				listReason = "waiting_for_executor";
			else if (isRecord(block) && block.kind === "time")
				listReason = "deferred";
			else listReason = "run_blocked";
		}
	} else if (item.executorType === "external_agent" && !item.projectId) {
		// The runners skip it, so it must not read as Ready.
		state = "evaluation_required";
		detail = "No runner takes Work without a project. Move it to a project.";
	} else if (item.executorId === "any-local" && facts.reassignmentWait) {
		state = "evaluation_required";
		detail = facts.reassignmentWait;
	}
	const reasons: WorkItemReadinessReason[] =
		state === "ready" ? [] : [{ code: state, detail: detail! }];
	// The open Check is the one source of truth for verifying: the Work itself
	// is never run again to verify it.
	const check =
		accepted &&
		item.handedInAt &&
		facts.reviewStep?.kind === "Check" &&
		!facts.reviewStep.ended &&
		!facts.reviewStep.startAt
			? facts.reviewStep
			: undefined;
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
		...(runLimit && { runLimit }),
		reasons,
		derivedAt,
		gates,
	};
}
