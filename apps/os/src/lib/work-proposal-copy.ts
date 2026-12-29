import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	SKILL_FAILURE_DECISION,
	SKILL_FAILURE_RECOMMENDATION,
	skillRunFailureAlert,
} from "@/lib/skill-run-failure-alert";

export function workProposalPresentation(item: WorkItem, mayDecide: boolean) {
	const decider = mayDecide ? "You" : "An organization owner or admin";
	const failure = skillRunFailureAlert(item);
	if (failure)
		return {
			decision: `${decider} can decide whether to investigate: ${SKILL_FAILURE_DECISION}`,
			recommendation: SKILL_FAILURE_RECOMMENDATION,
			reason: failure.reason,
		};

	const canQueueAgent =
		item.executorType !== "human" && item.dispatchState !== "held";
	const accept = canQueueAgent
		? "Accept adds it to Accepted work and may send it to an agent"
		: "Accept adds it to Accepted work";
	return {
		decision: `${decider} can decide whether to take on this task: ${accept}; Decline cancels it and shares any reason you give with the proposer.`,
	};
}

export const NO_PROPOSAL_RECOMMENDATION =
	"No recommendation to accept or decline.";

export function workProposalSummary(item: WorkItem, mayDecide: boolean) {
	const { decision, recommendation, reason } = workProposalPresentation(
		item,
		mayDecide,
	);
	if (recommendation)
		return `${reason}${/[.!?…]$/.test(reason) ? "" : "."} ${decision} Recommended: ${recommendation}`;

	const advice = item.metadata?.proposalDecisionId
		? "Recommended: Review Tedix’s notes on the task before deciding."
		: NO_PROPOSAL_RECOMMENDATION;
	return `${decision} ${advice}`;
}
