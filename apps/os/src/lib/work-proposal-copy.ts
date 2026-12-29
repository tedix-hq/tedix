import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { NO_RECOMMENDATION } from "@/components/choice-effects";
import {
	SKILL_FAILURE_EFFECTS,
	SKILL_FAILURE_RECOMMENDATION,
	skillRunFailureAlert,
} from "@/lib/skill-run-failure-alert";

export function workProposalPresentation(item: WorkItem, mayDecide: boolean) {
	const decider = mayDecide ? "You" : "An organization owner or admin";
	const failure = skillRunFailureAlert(item);
	if (failure)
		return {
			question: `${decider} can decide whether to investigate.`,
			effects: SKILL_FAILURE_EFFECTS,
			recommendation: SKILL_FAILURE_RECOMMENDATION,
			reason: failure.reason,
		};

	const canQueueAgent =
		item.executorType !== "human" && item.dispatchState !== "held";
	const cloudTedi = item.executorType === "tedi" && item.executorId === "tedi";
	return {
		question: `${decider} can decide whether to take on this task.`,
		effects: {
			accept: !canQueueAgent
				? "Adds it to Accepted work."
				: cloudTedi
					? "Adds it to Accepted work and starts Tedi in the cloud."
					: "Adds it to Accepted work and may send it to an agent.",
			decline: "Cancels it and shares any reason you give with the proposer.",
		},
	};
}

export function workProposalSummary(item: WorkItem, mayDecide: boolean) {
	const { question, effects, recommendation, reason } =
		workProposalPresentation(item, mayDecide);
	const decision = `${question} Accept: ${effects.accept} Decline: ${effects.decline}`;
	if (recommendation)
		return `${reason}${/[.!?…]$/.test(reason) ? "" : "."} ${decision} Recommended: ${recommendation}`;

	const advice = item.metadata?.proposalDecisionId
		? "Recommended: Review Tedix’s notes on the task before deciding."
		: NO_RECOMMENDATION;
	return `${decision} ${advice}`;
}
