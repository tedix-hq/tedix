export function normalizeSearchText(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function normalizeSearchTerms(query: string): string[] {
	return Array.from(new Set(normalizeSearchText(query).split(" "))).filter(
		Boolean,
	);
}

/** Add vocabulary for ambiguous platform nouns, never for exact tool names. */
export function discoveryIntent(query: string): {
	query: string;
	guidance?: string;
} {
	if (!query || query.includes("_")) return { query };
	const words = new Set(normalizeSearchTerms(query));
	const any = (...terms: string[]) => terms.some((term) => words.has(term));
	if (
		any("chat", "conversation") &&
		any("tool", "tools") &&
		any("approve", "allow", "authorize", "reject", "deny") &&
		any("call", "calls", "request", "requests", "pending", "waiting") &&
		!any("list", "find", "show", "read", "history")
	) {
		return {
			query: "list tedi approvals",
			guidance:
				"Only an authorized person can decide this tool request. Open the approval card in the original Tedix OS chat.",
		};
	}
	if (
		any("inbox") &&
		any("approval", "approvals", "requests", "decisions") &&
		!any("mail", "email", "gmail")
	)
		query += " work interactions";
	if (
		any("task", "tasks", "item", "items") &&
		any("worked", "ran", "executed", "tried")
	)
		query += " attempts";
	if (
		any("skill", "skills") &&
		any("slug", "slugs") &&
		any("read", "get", "load", "fetch")
	)
		query += " mcp";
	if (
		any("home") &&
		any("runs") &&
		any("conversation", "chat") &&
		!any("events", "messages")
	)
		query += " run set";
	return { query };
}

/**
 * Connecting and question words ("costs by tedi and model", "where can I see
 * this approval") would otherwise match hundreds of `_by_` names, `and`
 * descriptions and `cancel` tools, and push the tools that hold the answer off
 * the page.
 */
const QUERY_FILLER_TERMS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"by",
	"can",
	"could",
	"did",
	"do",
	"does",
	"for",
	"from",
	"has",
	"have",
	"how",
	"i",
	"in",
	"is",
	"it",
	"its",
	"me",
	"my",
	"of",
	"on",
	"or",
	"our",
	"per",
	"should",
	"that",
	"the",
	"there",
	"this",
	"to",
	"us",
	"was",
	"we",
	"what",
	"when",
	"where",
	"which",
	"with",
	"would",
	"you",
	"your",
]);

// Each term can be scored against every row in the catalog.
export const MAX_QUERY_TERMS = 16;

/**
 * Phrases whose words mislead a word-by-word match: "to-do" splits into two
 * filler words, "set up" reads as the verb "set", and "agent's" leaves an "s".
 */
const QUERY_PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
	[/['\u2019]s\b/gi, ""],
	[/\bto-?do(s?)\b/gi, "task$1"],
	[/\bset up\b/gi, "create"],
	[/\bbring back\b/gi, "restore"],
	[/\bmake a copy\b/gi, "copy"],
	// A question about what exists asks for a read.
	[/^\s*(?:which|what)\b(?! (?:can|could|do|does|should)\b)/i, "show "],
	[/^\s*who\b/i, "show who "],
];

/** A discovery query's search terms, without filler words when any remain. */
export function searchQueryTerms(query: string): string[] {
	// A tool name is searched as written: `list_me_events` needs its "me".
	if (/^\s*[\w.]*_[\w.]*\s*$/.test(query))
		return normalizeSearchTerms(query).slice(0, MAX_QUERY_TERMS);
	let plain = query;
	for (const [phrase, words] of QUERY_PHRASES)
		plain = plain.replace(phrase, words);
	const terms = normalizeSearchTerms(plain);
	const meaningful = terms.filter((term) => !QUERY_FILLER_TERMS.has(term));
	return (meaningful.length > 0 ? meaningful : terms).slice(0, MAX_QUERY_TERMS);
}

export function textContains(
	text: string | undefined,
	patterns: readonly RegExp[],
	maxChars?: number,
): boolean {
	if (!text) return false;
	const bounded =
		maxChars !== undefined && text.length > maxChars
			? text.slice(0, maxChars)
			: text;
	// A loop, not .some(): a closure per field per row was a large share of a
	// catalog-scale search's garbage.
	for (let index = 0; index < patterns.length; index++) {
		if (patterns[index]!.test(bounded)) return true;
	}
	return false;
}
