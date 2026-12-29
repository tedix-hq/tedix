import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { workExecutorAgents } from "@tedix/api-contract/utils/work-executor-label";
import { NO_RECOMMENDATION } from "@/components/choice-effects";
import {
	SKILL_FAILURE_EFFECTS,
	SKILL_FAILURE_RECOMMENDATION,
	skillRunFailureAlert,
} from "@/lib/skill-run-failure-alert";

export function workProposalPresentation(item: WorkItem, mayDecide: boolean) {
	const failure = skillRunFailureAlert(item);
	if (failure)
		return {
			question: mayDecide
				? "You can decide whether to investigate."
				: "Waiting for an organization owner or admin to decide whether to investigate.",
			effects: SKILL_FAILURE_EFFECTS,
			recommendation: SKILL_FAILURE_RECOMMENDATION,
			reason: failure.reason,
		};

	const canQueueAgent =
		item.executorType !== "human" && item.dispatchState !== "held";
	const cloudTedi = item.executorType === "tedi" && item.executorId === "tedi";
	return {
		question: mayDecide
			? "You can decide whether to take on this task."
			: "An organization owner or admin accepts or declines this task.",
		effects: {
			accept: !canQueueAgent
				? "Adds it to Accepted work."
				: cloudTedi
					? "Adds it to Accepted work and starts Tedi in the cloud."
					: item.executorType === "tedi"
						? "Adds it to Accepted work, and the chosen tedi can start."
						: item.executorType === "external_agent" && item.executorId
							? `Adds it to Accepted work. A connected computer with ${workExecutorAgents(item.executorId)} can then start it.`
							: "Adds it to Accepted work. Nobody is chosen yet, so an agent on a connected computer may start it. To give it to a person or a tedi, choose them first.",
			decline: "Cancels it and shares any reason you give with the proposer.",
		},
	};
}

export function workProposalSummary(item: WorkItem, mayDecide: boolean) {
	const { question, effects, recommendation, reason } =
		workProposalPresentation(item, mayDecide);
	if (!mayDecide)
		return reason
			? `${reason}${/[.!?…]$/.test(reason) ? "" : "."} ${question}`
			: question;
	const decision = `${question} Accept: ${effects.accept} Decline: ${effects.decline}`;
	if (recommendation)
		return `${reason}${/[.!?…]$/.test(reason) ? "" : "."} ${decision} Recommended: ${recommendation}`;

	// Only the task page can read Tedix's notes, and some hold no advice.
	return item.metadata?.proposalDecisionId
		? decision
		: `${decision} ${NO_RECOMMENDATION}`;
}
