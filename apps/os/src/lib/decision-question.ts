import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import { isVagueAsk } from "@tedix/api-contract/utils/decision-card-copy-validation";

/**
 * A written summary, unless its headline names no subject ("Ask the choice?").
 * Such a summary hides what is being decided, so the card shows the original
 * question instead.
 */
export function clearPresentation(value: unknown) {
	const copy = DecisionCardPresentationSchema.safeParse(value).data;
	return copy && !isVagueAsk(copy.title) ? copy : undefined;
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
