import type { QueryClient } from "@tanstack/react-query";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import type {
	DecisionCardAction,
	DecisionCardFeedback,
	DecisionCardKind,
} from "@/components/decision-card-types";
import { decisionText } from "@/shared/os-copy-decisions";

export function decisionSubmissionBody({
	action,
	kind,
	yesNo,
	askFace,
	answer,
	draft,
}: {
	action: DecisionCardAction;
	kind: DecisionCardKind;
	yesNo: boolean;
	askFace: { title: string } | null;
	answer: string;
	draft: string;
}) {
	if (action.intent === "reject") return action.label;
	if (kind !== "question") return draft.trim();
	if (yesNo && askFace)
		return `${decisionText("Yes")}: ${askFace.title.replace(/\?+$/, "")}`;
	return answer.trim();
}

export function decisionSubmissionFeedback({
	action,
	kind,
	body,
	draft,
	finalBody,
	feedback,
	editAction,
	feedbackAction,
	reason,
	reviewedChangesThrough,
}: {
	action: DecisionCardAction;
	kind: DecisionCardKind;
	body: string;
	draft: string;
	finalBody: string;
	feedback: string;
	editAction?: DecisionCardAction;
	feedbackAction?: DecisionCardAction;
	reason?: string;
	reviewedChangesThrough?: string;
}): DecisionCardFeedback {
	const draftChanged = draft !== body;
	const note = feedback.trim();
	return {
		action: action.id,
		signal:
			action.id === editAction?.id
				? "edited"
				: action.id === feedbackAction?.id
					? "free-text"
					: reason
						? "reason"
						: action.intent === "reject"
							? "rejected"
							: draftChanged
								? "edited"
								: note
									? "free-text"
									: kind === "question"
										? "answer"
										: "approve-as-is",
		body: finalBody || action.label,
		...(draftChanged ? { originalBody: body } : {}),
		...(reason ? { reason } : {}),
		...(note ? { feedback: note } : {}),
		...(reviewedChangesThrough ? { reviewedChangesThrough } : {}),
	};
}

export async function saveDecisionCardRevision(
	revision: CardRevisionTarget,
	body: string,
	queryClient: QueryClient | undefined,
) {
	const { osApi } = await import("@/lib/api");
	const { osQuery } = await import("@/lib/os-query-options");
	const history = await osApi.workInteractions.cardHistory({
		requestId: revision.requestId,
	});
	const result = await osApi.workInteractions.reviseCard({
		requestId: revision.requestId,
		expectedRequestVersion: revision.version,
		expectedRevision: history.revisions.at(-1)?.revision ?? 0,
		body,
	});
	await queryClient?.invalidateQueries({
		queryKey: osQuery.workInteractions.key(),
	});
	return result;
}
