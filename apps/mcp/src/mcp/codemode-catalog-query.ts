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

/** A discovery query's search terms, without filler words when any remain. */
export function searchQueryTerms(query: string): string[] {
	// "to-do" would split into two filler words; Tedix tools call it a task.
	const terms = normalizeSearchTerms(
		query.replace(/\bto-?do(s?)\b/gi, "task$1"),
	);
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
