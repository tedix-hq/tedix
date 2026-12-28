/** The longest question text a new Work request may store. */
export const WORK_INTERACTION_PROMPT_MAX = 20_000;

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
