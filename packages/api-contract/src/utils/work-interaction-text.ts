/** The longest question text a new Work request may store. */
export const WORK_INTERACTION_PROMPT_MAX = 20_000;

export const SHARED_QUESTION_DECISION_PREFIX = "shared-question-decision:";

export function sharedQuestionDecisionBody(
	groupId: string,
	choice: string,
	reason: string,
) {
	return [
		`Final choice: ${choice.trim()}`,
		`Reason: ${reason.trim()}`,
		`[Question and replies](/work/interactions/${groupId})`,
	].join("\n\n");
}

/** Trim to `limit` characters, ending with `notice` when text was left out. */
export function fitInteractionText(
	value: string,
	limit: number,
	notice = "…",
): string {
	const text = value.trim();
	if (text.length <= limit) return text;
	const prefix = text
		.slice(0, limit - notice.length)
		.replace(/[\uD800-\uDBFF]$/, "");
	return `${prefix.trimEnd()}${notice}`;
}
