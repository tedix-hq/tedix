import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { workExecutorAgents } from "@tedix/api-contract/utils/work-executor-label";
import { WorkExecutorSchema } from "@tedix/api-contract/schemas/work-execution";
import { NO_RECOMMENDATION } from "@/components/choice-effects";
import { isLocalSession } from "@/lib/local-inference";
import {
	SKILL_FAILURE_EFFECTS,
	SKILL_FAILURE_RECOMMENDATION,
	skillRunFailureAlert,
} from "@/lib/skill-run-failure-alert";

export function workProposalPresentation(
	item: WorkItem,
	mayDecide: boolean,
	isProposer = false,
	/** The tedi that starts; null when the chosen one is not theirs to use. */
	tediName?: string | null,
) {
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
	const cloudTedi =
		item.executorType === "tedi" &&
		(item.executorId === "tedi" || Boolean(tediName));
	return {
		question: mayDecide
			? "You can decide whether to take on this task."
			: "An organization owner or admin accepts or declines this task.",
		effects: {
			accept: !canQueueAgent
				? "Adds it to Accepted work."
				: isLocalSession()
					? item.executorType === "tedi"
						? "Adds it to Accepted work. Tedi can’t do tasks on this computer, so choose who does it first."
						: item.executorType === "external_agent" && item.executorId
							? WorkExecutorSchema.safeParse(item.executorId).success
								? `Adds it to Accepted work. ${workExecutorAgents(item.executorId)} on this computer can then start it.`
								: "Adds it to Accepted work so the assigned agent can start it."
							: "Adds it to Accepted work. Nobody is chosen yet, so choose who does it."
					: cloudTedi
						? `Adds it to Accepted work and starts ${tediName ?? "Tedi"} in the cloud.`
						: item.executorType === "tedi"
							? tediName === null
								? "Adds it to Accepted work, but the chosen tedi isn’t available to you, so it can’t start. Choose another one first."
								: "Adds it to Accepted work, and the chosen tedi can start."
							: item.executorType === "external_agent" && item.executorId
								? `Adds it to Accepted work. A connected computer with ${workExecutorAgents(item.executorId)} can then start it.`
								: "Adds it to Accepted work. Nobody is chosen yet, so it waits for an agent on a connected computer. To give it to Tedi or a person, choose them first.",
			decline: isProposer
				? "Cancels the task."
				: "Cancels it and shares any reason you give with the proposer.",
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
