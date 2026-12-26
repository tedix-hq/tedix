import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import {
	decisionAnswerCopy,
	replyOnly,
} from "@tedix/api-contract/utils/decision-answer-copy";
import { isVagueAsk } from "@tedix/api-contract/utils/decision-card-copy-validation";

/**
 * A written summary, unless its headline names no subject ("Ask the choice?").
 * Such a summary hides what is being decided, so the card shows the original
 * question instead.
 */
export function clearPresentation(
	value: unknown,
	request?: Parameters<typeof decisionAnswerCopy>[1],
) {
	const copy = DecisionCardPresentationSchema.safeParse(value).data;
	if (!copy || (copy.version === 1 && request && replyOnly(request)))
		return undefined;
	const face = copy.version === 2 ? decisionAnswerCopy(copy, request) : copy;
	return !isVagueAsk(face.title) ? face : undefined;
}

/**
 * The headline of a question shown in its own words. One that names no subject
 * gives way to the task it is about, else to the first sentence that does.
 */
export function questionHeading(
	question: string,
	taskTitle: string | null | undefined,
	fullText = "",
): string {
	if (!isVagueAsk(question)) return question;
	if (taskTitle) return taskTitle;
	const first = /^[^\n]+?[.!?](?=\s|$)|^[^\n]+/.exec(fullText.trim())?.[0];
	return first && first.length <= 200 && !isVagueAsk(first) ? first : question;
}
