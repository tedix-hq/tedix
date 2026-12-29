/** Provenance marker on auto-title `conversation.updated` payloads. */
export const KERNEL_AUTO_TITLE_SOURCE = "kernelRuntime.autoTitle";

/** Titles that carry no information — never persist these. */
const PLACEHOLDER_TITLE_RE =
	/^(conversation|chat|session|thread|new|new chat|untitled|untitled chat|home|title)$/i;

/** Reject refusal-shaped model output rather than using it as a chat label. */
const REFUSAL_TITLE_RE =
	/^(i['’]?\s?m sorry\b|sorry\b|i apologi|i can['’]?t\b|i cannot\b|i['’]?m unable\b|unable to\b|i won['’]?t\b|as an ai\b)/i;

const CONVERSATION_TITLE_MAX_WORDS = 6;

/** Hex ids and their fragments (`3f2a9c1e`, `3f2a9c1e-6b7d`). */
const HEX_ID_TITLE_RE = /^[0-9a-f]+(?:-[0-9a-f]+)*$/i;

/**
 * A code or id instead of words (`A304`, `Q3-17`, a uuid fragment): it has a
 * digit and either no run of three letters or only hex and dashes.
 */
function isCodeLikeConversationTitle(
	title: string | null | undefined,
): boolean {
	const value = title?.trim() ?? "";
	if (!/\d/.test(value)) return false;
	if (value.length >= 8 && HEX_ID_TITLE_RE.test(value)) return true;
	return !/\p{L}{3}/u.test(value);
}

/** Leading politeness that spends title words ("Please", "Can you", "Bitte"). */
const REQUEST_PREAMBLE_RE =
	/^(?:please|pls|hey|hi|hello|hallo|bitte|can you|could you|would you|kannst du|könntest du)\b[\s,:]*/i;

/** Characters without a letter shape, which a screen shows as a box. */
const UNPRINTABLE_RE = /[\p{Noncharacter_Code_Point}\p{Co}\p{Cs}\p{Cc}]/gu;

/** Context envelopes are references, not the conversation's topic. */
export function stripConversationTitleContext(value: string): string {
	return value
		.replace(/\[\[tedix-context:[^\]\r\n]*\]\]/g, " ")
		.replace(/\[\[tedix-context:[^\r\n]*/g, " ")
		.trim();
}

/**
 * Clean the first non-empty line and cap it at six words or 80 characters.
 * Empty, placeholder, refusal and code-like titles return `null`.
 */
export function sanitizeConversationTitle(
	raw: string | null | undefined,
): string | null {
	if (typeof raw !== "string") return null;
	let title =
		stripConversationTitleContext(raw)
			.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "";
	title = title.replace(UNPRINTABLE_RE, " ").trim();
	// Strip leading markdown/list decoration ("# ", "> ", "- ", "* ").
	title = title.replace(/^[#>*\-\s]+/, "");
	// Strip a leading "Title:" style prefix some models add.
	title = title.replace(/^title\s*[:-]\s*/i, "");
	// Unwrap symmetric quote/backtick wrappers (possibly nested).
	for (;;) {
		const wrapped = title.match(/^["'`“”‘’](.*)["'`“”‘’]$/);
		const inner = wrapped?.[1]?.trim();
		if (inner === undefined || inner.length === 0 || inner === title) break;
		title = inner;
	}
	title = title.replace(/\s+/g, " ").trim();
	title = title.replace(/[.!?,;:]+$/, "").trim();
	if (!title) return null;
	const words = title.split(" ");
	if (words.length > CONVERSATION_TITLE_MAX_WORDS)
		title = words.slice(0, CONVERSATION_TITLE_MAX_WORDS).join(" ");
	if (title.length > 80) title = title.slice(0, 80).trim();
	title = title.replace(/[.!?,;:]+$/, "").trim();
	if (PLACEHOLDER_TITLE_RE.test(title)) return null;
	if (REFUSAL_TITLE_RE.test(title)) return null;
	if (isCodeLikeConversationTitle(title)) return null;
	return title;
}

/**
 * Pick the first usable sentence for a provisional or fallback title.
 * For example, "A304. Please draft the reply" becomes "Draft the reply".
 */
export function fallbackConversationTitle(userContent: string): string | null {
	const content = stripConversationTitleContext(userContent);
	for (const sentence of content.split(/[.!?\n]/)) {
		let request = sentence.trim();
		const original = request;
		for (let previous = ""; previous !== request;) {
			previous = request;
			request = request.replace(REQUEST_PREAMBLE_RE, "");
		}
		if (request !== original)
			request = request.charAt(0).toUpperCase() + request.slice(1);
		const title = sanitizeConversationTitle(request);
		if (title) return title;
	}
	return null;
}
