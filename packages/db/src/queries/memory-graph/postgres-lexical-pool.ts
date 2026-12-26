import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { memoryFacts } from "../../schema-pg/core";

import type { DbQueryClient } from "../../query-client";

import { eligibleColumns, withinBudget } from "./recall-query";
import type { LexicalTerm } from "./lexical-recall-terms";
import type { RecallScope } from "./recall-types";

/** Eligible facts read to see which words are common in this organization. */
const LEXICAL_RECALL_SAMPLE = 32;

export function tsText(terms: string[], operator: "|" | "&" = "|"): string {
	return terms.map((term) => `'${term}'`).join(` ${operator} `);
}

export function tsTerms(terms: string[]): SQL {
	return sql`to_tsquery('simple', ${tsText(terms)})`;
}

function postgresLexicalPool(
	db: DbQueryClient,
	scope: RecallScope,
	contentVector: SQL,
	limit: number,
) {
	const facts = memoryFacts;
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

/** Languages whose stop words Postgres ships with every installation. */
const STOP_WORD_DICTIONARIES = [
	"danish",
	"dutch",
	"english",
	"finnish",
	"french",
	"german",
	"hungarian",
	"italian",
	"norwegian",
	"portuguese",
	"russian",
	"spanish",
	"swedish",
	"turkish",
];

/**
 * How common each word of a question is. Three sources, no word list of our
 * own: Postgres's stop-word dictionaries, the table statistics ANALYZE keeps
 * for recall_vector (all organizations together), and a small sample of this
 * organization's facts for words that are common only here.
 */
export async function describeLexicalTerms(
	db: DbQueryClient,
	scope: RecallScope,
	terms: string[],
	contentVector: SQL,
	budgetMs: number | undefined,
): Promise<LexicalTerm[]> {
	const sample = postgresLexicalPool(
		db,
		scope,
		// Concatenating an empty vector preserves lexemes and positions while
		// detoasting the stored vector once. Otherwise each @@ below can read
		// and decompress the same out-of-line vector again.
		sql`(${contentVector}) || ''::tsvector`,
		LEXICAL_RECALL_SAMPLE,
	);
	const stop = sql.join(
		STOP_WORD_DICTIONARIES.map(
			(language) =>
				sql`ts_lexize(${sql.raw(`'${language}_stem'`)}, asked.term) = '{}'`,
		),
		sql` OR `,
	);
	const described = db
		.select({
			term: sql<string>`asked.term`.as("asked_term"),
			stop: sql<boolean>`coalesce(${stop}, false)`.as("asked_stop"),
			frequency: sql<number | null>`listed.frequency`.as("asked_frequency"),
			hits: sql<number>`sampled.hits`.mapWith(Number).as("asked_hits"),
			sampled: sql<number>`sampled.total`.mapWith(Number).as("asked_sampled"),
		})
		.from(
			sql`unnest(${sql.param(terms)}::text[]) WITH ORDINALITY AS asked(term, position)`,
		)
		.leftJoin(
			sql`(
				SELECT element.lexeme, element.frequency
				FROM pg_catalog.pg_stats AS stats
				CROSS JOIN LATERAL unnest(
					stats.most_common_elems::text::text[], stats.most_common_elem_freqs::float8[]
				) AS element(lexeme, frequency)
				WHERE stats.schemaname = 'public' AND stats.tablename = 'memory_facts'
					AND stats.attname = 'recall_vector'
			) AS listed`,
			sql`listed.lexeme = asked.term`,
		)
		.crossJoin(sql`(
			WITH facts AS MATERIALIZED (SELECT content_vector FROM ${sample})
			SELECT word.term, count(facts.content_vector) AS total,
				count(*) FILTER (WHERE facts.content_vector @@ word.query) AS hits
			FROM (
				SELECT term, to_tsquery('simple', quote_literal(term)) AS query
				FROM unnest(${sql.param(terms)}::text[]) AS term
			) AS word LEFT JOIN facts ON true
			GROUP BY word.term
		) AS sampled`)
		.where(sql`sampled.term = asked.term`)
		.orderBy(sql`asked.position`);
	try {
		return await withinBudget(db, described, budgetMs);
	} catch {
		// Search every word alike rather than not at all.
		return terms.map((term) => ({
			term,
			stop: false,
			frequency: null,
			hits: 0,
			sampled: 0,
		}));
	}
}
