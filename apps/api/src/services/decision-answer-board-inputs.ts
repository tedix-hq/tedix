import type { DeckNotUsefulReason } from "@tedix/api-contract/schemas/deck-pipeline";
import type { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";

export type DecisionCard = NonNullable<
	Awaited<ReturnType<typeof getWorkInteraction>>
>;

export type BoardAnswer =
	| {
			kind: "answer";
			responseId: string;
			responseKind: string;
			body: string;
			choice?: string;
			/** The person's own words typed with the answer. */
			instruction?: string;
			at: string;
	  }
	| {
			kind: "not_useful";
			reason: DeckNotUsefulReason;
			note?: string;
			at: string;
	  };

const NOT_USEFUL_TEXT: Record<DeckNotUsefulReason, string> = {
	already_decided: "already decided",
	expired: "no longer current",
	agent_could_do: "an agent can do this",
	duplicate: "a duplicate",
	not_for_me: "not for me",
};

/** What the board should do with Work the answer creates. */
export function answerDisposition(answer: BoardAnswer) {
	if (answer.kind === "not_useful") return "cancel" as const;
	if (answer.choice === "approve" || answer.responseKind === "handoff_accepted")
		return "accept" as const;
	if (answer.choice === "reject" || answer.responseKind === "handoff_declined")
		return "cancel" as const;
	return "propose" as const;
}

export function answerSentence(subject: string, answer: BoardAnswer) {
	const said =
		answer.kind === "not_useful"
			? `marked it not needed (${NOT_USEFUL_TEXT[answer.reason]})${answer.note ? `: ${answer.note}` : ""}. Agents should not ask this again`
			: `answered: ${answer.body}`;
	const next =
		answer.kind === "answer" && answer.instruction
			? `\n\nWhat to do next, in their words: ${answer.instruction}`
			: "";
	return `Decision recorded for “${subject}” — ${said.replace(/[.!?\s]+$/, "")}.${next}`.slice(
		0,
		4000,
	);
}

export function buildDecisionWorkInput(
	request: DecisionCard,
	answer: BoardAnswer,
	projectId: string,
	sourceIntentId: string,
	sentence: string,
) {
	return {
		title: request.subject.slice(0, 500),
		description: `${request.prompt.slice(0, 8000)}\n\n${sentence}`.slice(
			0,
			10_000,
		),
		workKind: "other" as const,
		riskLevel: "low" as const,
		projectId,
		sourceIntentId,
		metadata: {
			source: "decision-card",
			requestId: request.id,
			...(answer.kind === "answer" ? { responseId: answer.responseId } : {}),
		},
	};
}

export function buildDecisionCommentInput(
	requestId: string,
	answer: BoardAnswer,
	p: { orgId: string; workItemId: string; personId: string; sentence: string },
) {
	return {
		id: `decision-answer:${requestId}:${answer.kind === "answer" ? answer.responseId : "not-useful"}`,
		orgId: p.orgId,
		workItemId: p.workItemId,
		authorType: "user" as const,
		authorId: p.personId,
		recordActivity: true,
		// A recorded decision should reach the owner's running executor for acknowledgment.
		opensOwnerUpdate: true,
		body: p.sentence,
		metadata: {
			schema: "tedix.decision-answer.v1",
			requestId,
			decision: answer.kind === "answer" ? "answered" : "not_useful",
			...(answer.kind === "answer"
				? {
						responseId: answer.responseId,
						...(answer.choice ? { choice: answer.choice } : {}),
					}
				: { reason: answer.reason }),
		},
		createdAt: answer.at,
	};
}
