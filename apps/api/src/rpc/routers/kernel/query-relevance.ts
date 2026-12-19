/**
 * Rank items by cheap lexical relevance to the operator message, preserving
 * the original order among ties (original order = the query's own recency /
 * priority ordering, so a query with no signal degrades to today's behavior).
 *
 * Deterministic, no LLM, no I/O — safe on the synchronous routing hot path.
 * Used to decide which candidates fill the fixed-shape context slots when an
 * inventory outgrows its render cap; never to grow the slots themselves.
 */
export function rankByQueryRelevance<T>(
	items: readonly T[],
	query: string | undefined,
	textOf: (item: T) => string,
): T[] {
	const terms = [
		...new Set(
			(query ?? "")
				.toLowerCase()
				.split(/[^a-z0-9]+/)
				.filter((term) => term.length > 2),
		),
	];
	if (terms.length === 0 || items.length === 0) return [...items];
	const scored = items.map((item, index) => {
		const text = textOf(item).toLowerCase();
		let score = 0;
		for (const term of terms) {
			if (text.includes(term)) score++;
		}
		return { item, index, score };
	});
	if (!scored.some((entry) => entry.score > 0)) return [...items];
	return scored
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.map((entry) => entry.item);
}
