/** Hard cap for a derived Work Item title (first clause, no trailing punctuation). */
const DELEGATION_WORK_ITEM_TITLE_MAX = 60;

/**
 * Derive a short imperative Work Item title from an operator prompt. A raw
 * prompt is never used as a title: it is often a paragraph, carries
 * formatting instructions ("as a markdown table…"), and reads as noise on the
 * board. Rules, in order:
 *  1. An explicit `title` wins (trimmed, capped).
 *  2. Otherwise the FIRST CLAUSE of the prompt — up to the first sentence
 *     terminator, semicolon, colon, em dash, or newline — with leading
 *     courtesy ("please", "can you", "could you", "por favor", "puedes")
 *     stripped and the first letter capitalized.
 *  3. Capped at {@link DELEGATION_WORK_ITEM_TITLE_MAX} chars on a word
 *     boundary, with any trailing punctuation removed.
 *  4. Empty input ⇒ "Home delegation".
 */
export function delegationWorkItemTitle(
	content: string,
	explicitTitle?: string,
): string {
	const explicit = explicitTitle?.trim().replace(/\s+/g, " ");
	if (explicit) return capTitle(explicit);
	// A context reference carries its own colons, so clause-splitting below would
	// stop inside the token and title the item `[[tedix-context`. Four items on
	// the board were created that way, with the real instruction left in the body
	// and the widget hiding them from customers rather than the title being
	// right. Drop the references before deriving anything from the text.
	const flat = content
		.replace(/\[\[[^\]]*\]\]/g, " ")
		.replace(/\[\[[^\n]*/g, " ")
		.trim()
		.replace(/\s+/g, " ");
	if (!flat) return "Home delegation";
	// A period ends a sentence only before a space or the end, so a quoted tool
	// such as billing.get_agent_usage stays whole: cut at its dot, the title
	// read "Verify billing" and acceptance rated the read ask high risk.
	// An em or en dash ends the clause with or without spaces ("Fix the
	// login—then deploy staging"); a hyphen only when spaced, so hyphenated
	// words such as "follow-up" stay whole.
	const clause = flat.split(/[!?;:\n—–]|\.(?=\s|$)|\s-\s/)[0]?.trim() ?? flat;
	const stripped = clause
		.replace(
			/^(?:(?:hi|hello|hey|hola)[,!\s]+)?(?:please|por favor)[,\s]+/i,
			"",
		)
		.replace(
			/^(?:can|could|would|will)\s+you\s+(?:please\s+)?|^(?:puedes|podr[ií]as|me\s+puedes)\s+/i,
			"",
		)
		.trim();
	const base = stripped || clause || flat;
	return capTitle(base.charAt(0).toUpperCase() + base.slice(1));
}

function capTitle(value: string): string {
	let out = value;
	if (out.length > DELEGATION_WORK_ITEM_TITLE_MAX) {
		out = out.slice(0, DELEGATION_WORK_ITEM_TITLE_MAX);
		const lastSpace = out.lastIndexOf(" ");
		if (lastSpace > DELEGATION_WORK_ITEM_TITLE_MAX / 2)
			out = out.slice(0, lastSpace);
	}
	out = out.replace(/[\s.,;:!?…\-—–]+$/u, "").trim();
	return out || "Home delegation";
}
