import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { eligibleColumns, withinBudget } from "./recall-query";
import type { RecallScope } from "./recall-types";

export const LEXICAL_RECALL_DENSITY_SAMPLE = 32;

export function tsTerms(terms: string[]): SQL {
	return sql`to_tsquery('simple', ${terms.map((term) => "'" + term.replaceAll("'", "''") + "'").join(" | ")})`;
}

export function postgresLexicalPool(
	db: DbQueryClient,
	scope: RecallScope,
	contentVector: SQL,
	limit: number,
) {
	const facts = coreTable(db, d1MemoryFacts);
	return (
		db
			.select({
				factId: sql<string>`${facts.id}`.as("pool_fact_id"),
				contentVector:
					sql`CASE WHEN ${eligibleColumns(db, scope)} THEN ${contentVector} END`.as(
						"content_vector",
					),
			})
			.from(facts)
			// The live-rank index can stop after LIMIT even for a sparse private
			// or domain scope. Such rows contribute no vector to the search.
			.where(
				and(
					eq(facts.organizationId, scope.organizationId),
					isNull(facts.archivedAt),
				),
			)
			.orderBy(
				desc(facts.archivedAt),
				desc(facts.validTo),
				desc(facts.confidence),
			)
			.limit(limit)
			.as("lexical_pool")
	);
}

/**
 * Sample matches once for both term frequency and the sparse/dense plan.
 * A mask retains which terms occur together in a fact without sending the
 * vectors themselves to the caller. recallTerms caps the mask at 24 bits.
 */
export async function samplePostgresLexicalMatches(
	db: DbQueryClient,
	scope: RecallScope,
	terms: string[],
	contentVector: SQL,
	budgetMs: number | undefined,
): Promise<number[] | undefined> {
	const sample = postgresLexicalPool(
		db,
		scope,
		// Concatenating an empty vector preserves lexemes and positions while
		// detoasting the stored vector once. Otherwise each @@ below can read
		// and decompress the same out-of-line vector again.
		sql`(${contentVector}) || ''::tsvector`,
		LEXICAL_RECALL_DENSITY_SAMPLE,
	);
	const bits = terms.map(
		(term, order) =>
			sql`CASE WHEN ${sample.contentVector} @@ ${tsTerms([term])} THEN ${1 << order}::integer ELSE 0 END`,
	);
	// Most facts miss every term. Check the union once before reading the
	// same vector for each bit. Keep misses in the density denominator.
	const matches = db
		.select({
			mask: sql<number>`CASE WHEN ${sample.contentVector} @@ ${tsTerms(terms)}
				THEN ${sql.join(bits, sql` + `)} ELSE 0 END`
				.mapWith(Number)
				.as("term_mask"),
		})
		.from(sample);
	try {
		return (await withinBudget(db, matches, budgetMs)).map(({ mask }) => mask);
	} catch {
		return undefined;
	}
}
