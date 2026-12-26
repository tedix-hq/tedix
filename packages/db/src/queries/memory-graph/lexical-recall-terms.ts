export function recallTerms(query: string): string[] {
	return [
		...new Set(
			query
				.normalize("NFKC")
				.toLowerCase()
				.match(/[\p{L}\p{N}_-]+/gu) ?? [],
		),
	]
		.filter((term) => term.length >= 2)
		.slice(0, 24);
}

/** A search keeps at most this many of its least common terms. */
const LEXICAL_RECALL_MAX_TERMS = 8;

export function selectPostgresLexicalTerms(
	terms: string[],
	matches: number[],
): string[] {
	const counted = terms.map((term, order) => ({
		term,
		order,
		hits: matches.filter((mask) => (mask & (1 << order)) !== 0).length,
	}));
	// +0.5 keeps terms with one or two sampled hits beside an unsampled one.
	const rarest = Math.min(...counted.map(({ hits }) => hits)) + 0.5;
	return counted
		.filter(({ hits }) => hits + 0.5 <= rarest * 4)
		.sort((a, b) => a.hits - b.hits || a.order - b.order)
		.slice(0, LEXICAL_RECALL_MAX_TERMS)
		.map(({ term }) => term);
}
