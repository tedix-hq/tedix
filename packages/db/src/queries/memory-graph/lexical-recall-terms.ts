import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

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

/**
 * A search is an OR of its words, and one common word ("the", "check") makes
 * FTS5 score most of the shared index before the tenant filter applies:
 * about 20,000 rows per call on 21 Nov 2026, for long and short queries
 * alike. Keep the least common terms by index document count and drop terms
 * far more common than the rarest one; BM25 gives those little weight.
 * Terms the index does not hold match nothing and are dropped; terms the
 * tokenizer splits or folds (hyphens, accents) cannot be looked up and are
 * kept.
 */
export async function selectLexicalTerms(
	db: DbQueryClient,
	terms: string[],
): Promise<string[]> {
	if (terms.length <= 1) return terms;
	let rows: { term: string; doc: number }[];
	try {
		rows = await db
			.select({ term: sql<string>`term`, doc: sql<number>`doc` })
			.from(sql`memory_fact_fts_recall_vocab`)
			.where(
				sql`term IN (SELECT value FROM json_each(${JSON.stringify(terms)}))`,
			);
	} catch {
		return terms;
	}
	const docs = new Map(rows.map((row) => [row.term, Number(row.doc)]));
	// Do not fill unused slots with corpus-wide words: even one broad OR arm
	// makes BM25 read docsize for every match before the candidate LIMIT.
	const maxDocs = Math.min(...docs.values()) * 16;
	const plain = (term: string) =>
		/^[\p{L}\p{N}]+$/u.test(term) && term === term.normalize("NFD");
	return terms
		.filter((term) => docs.has(term) || !plain(term))
		.map((term, order) => ({ term, order, doc: docs.get(term) ?? 0 }))
		.filter(({ doc }) => doc <= maxDocs)
		.sort((a, b) => a.doc - b.doc || a.order - b.order)
		.slice(0, LEXICAL_RECALL_MAX_TERMS)
		.map(({ term }) => term);
}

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
