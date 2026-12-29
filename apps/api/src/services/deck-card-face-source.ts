import { AttentionOfferedChoicesSchema } from "@tedix/api-contract/schemas/attention-option";
import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import { type DeckCard } from "@tedix/api-contract/schemas/attention";
import { workApprovalDecision } from "@tedix/api-contract/utils/work-approval-decision";
import { decisionCardProducerContext } from "./decision-card-prompt";
import {
	decisionCardSubject,
	NEXT_STEP_BODY,
	nextStepCard,
	subjectIssues,
} from "./decision-card-subject";

/** What a task approval asks and what each answer does, in the words the card's buttons use. */
function workApprovalSource(row: NonNullable<DeckCard["workApproval"]>) {
	const { what, ifApproved, ifRejected } = workApprovalDecision({
		action: row.proposal.action,
		proposal: row.proposal.proposal,
		taskTitle: row.workItem.title,
	});
	return {
		action: row.proposal.action,
		rationale: row.proposal.requestRationale,
		task: row.workItem.title,
		request: what,
		ifApproved,
		ifRejected,
	};
}

/** Display-only source. Never send saved tool arguments or executable effects to the writer. */
export function deckCardWritingSource(card: DeckCard) {
	const request = card.interaction?.request;
	return {
		subject: request?.subject ?? card.label,
		// The day "today" and "tomorrow" in the request text are counted from.
		createdAt: request?.requestedAt,
		prompt:
			(typeof request?.metadata.cardContent === "string"
				? request.metadata.cardContent
				: request?.prompt) ??
			(card.factory
				? `${card.factory.why}\nDraft: ${card.factory.draft}\nSource: ${card.factory.sourceText}`
				: card.workApproval
					? JSON.stringify(workApprovalSource(card.workApproval))
					: card.runtimeApproval
						? JSON.stringify({
								description: card.runtimeApproval.description,
								question: card.runtimeApproval.review.operatorQuestion,
								summary: card.runtimeApproval.review.summary,
							})
						: copySpec.unknownConsequence),
		kind: request?.kind === "handoff" ? "handoff" : card.kind,
		metadata: {
			source: request?.metadata.source,
			schema: request?.metadata.schema,
			absoluteDates: { dueAt: card.dueAt, deadline: card.deadline },
			reason: request?.metadata.reason,
			sourceOptions: AttentionOfferedChoicesSchema.safeParse(request?.metadata)
				.data?.decisionCard?.options,
			producerContext: card.factory
				? copySpec.producerContext.factory
				: card.workApproval
					? copySpec.producerContext.workApproval
					: card.runtimeApproval
						? copySpec.producerContext.runtimeApproval
						: decisionCardProducerContext(request?.metadata ?? {}),
			decisionClass: card.decision?.classId ?? card.kind,
			decisionDeck: card.decision
				? {
						...card.decision,
						options: card.decision.options.map(
							({ effect: _, ...option }) => option,
						),
					}
				: undefined,
			// Who is affected and whether a click performs the step shape the face.
			laneNudge: request?.metadata.laneNudge,
			cardSubject: request?.metadata.cardSubject,
		},
	};
}

/** A saved face that misnames who is affected, or promises a reminder's effect, is regenerated. */
export function faceKeepsSubject(
	copy: {
		title: string;
		context?: string;
		body: string;
		recommendation: string;
	},
	source: ReturnType<typeof deckCardWritingSource>,
) {
	const step = nextStepCard(source);
	return (
		!subjectIssues(copy, decisionCardSubject(source)).length &&
		(!step || copy.body === NEXT_STEP_BODY[step])
	);
}
