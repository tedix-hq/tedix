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

/** What Postgres knows about one word of a question. */
export interface LexicalTerm {
	term: string;
	/** A stop word in one of Postgres's own language dictionaries. */
	stop: boolean;
	/** Share of all facts holding it, from table statistics; null if unlisted. */
	frequency: number | null;
	/** Eligible facts holding it, out of the `sampled` ones read. */
	hits: number;
	sampled: number;
}

export interface WeightedTerm {
	term: string;
	weight: number;
}

/** A search keeps at most this many of its rarest terms. */
const LEXICAL_RECALL_MAX_TERMS = 8;
/** Terms searched in pairs as well: 6 pairs beside 8 single terms. */
const LEXICAL_RECALL_PAIRED_TERMS = 4;
/** Statistics list the ~1,000 commonest words; the rest are rarer than this. */
const RAREST_SHARE = 0.001;

/**
 * The question's telling words, rarest first, weighted by how rare they are.
 * Everyday words stay only when the question has no others. A word far more
 * common than the rarest one is dropped: it matches most of the memory.
 */
export function weighLexicalTerms(terms: LexicalTerm[]): WeightedTerm[] {
	const telling = terms.filter(({ stop }) => !stop);
	const weighted = (telling.length ? telling : terms)
		.map(({ term, frequency, hits, sampled }) => {
			// One or two sampled hits are chance, not a common word.
			const seen = hits > 2 ? hits / sampled : 0;
			const share = Math.max(RAREST_SHARE, frequency ?? 0, seen);
			return { term, weight: Math.log(1 + 1 / share) };
		})
		.sort((a, b) => b.weight - a.weight);
	const least = (weighted[0]?.weight ?? 0) * 0.3;
	return weighted
		.filter(({ weight }) => weight >= least)
		.slice(0, LEXICAL_RECALL_MAX_TERMS);
}

/** Each kept word, and each pair of the rarest ones, is read separately. */
export function lexicalProbes(
	terms: WeightedTerm[],
): { terms: string[]; weight: number }[] {
	const paired = terms.slice(0, LEXICAL_RECALL_PAIRED_TERMS);
	return [
		...paired.flatMap((a, i) =>
			paired.slice(i + 1).map((b) => ({
				terms: [a.term, b.term],
				weight: a.weight + b.weight,
			})),
		),
		...terms.map(({ term, weight }) => ({ terms: [term], weight })),
	];
}
