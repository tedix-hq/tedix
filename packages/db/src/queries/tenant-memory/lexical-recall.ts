import { and, sql } from "drizzle-orm";

import type { DbQueryClient } from "../../query-client";
import { memoryFacts } from "../../schema/memory-facts";
import { normalizeTenantScope } from "../../tenant-scope";
import type {
	RecallCandidate,
	RecallScope,
} from "../memory-graph/recall-types";
import { recallTerms, selectLexicalTerms } from "./lexical-recall-terms";
import { eligible } from "./recall-query";

export async function lexicalRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
): Promise<RecallCandidate[]> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const parsed = recallTerms(query);

	// Explicit historical clocks need the full index: recall projection expiry
	// follows wall time. Graph-anchor searches also keep their complete corpus.
	const fullIndex = Boolean(scope.includeGraphAnchors || scope.now);
	const terms = fullIndex ? parsed : await selectLexicalTerms(db, parsed);
	if (!terms.length) return [];
	const match = terms.map((term) => `"${term}"`).join(" OR ");
	const index = sql.identifier(
		fullIndex ? "memory_fact_fts" : "memory_fact_fts_recall",
	);
	return (
		db
			.select({
				factId: sql<string>`${memoryFacts.id}`.as("fact_id"),
				score: sql<number>`-${index}.rank`.as("lexical_score"),
			})
			// Native rank streams BM25 matches; NOT INDEXED keeps the fact rowid
			// lookup instead of a tenant-index walk. Filter before LIMIT so invalid
			// high-ranking matches cannot crowd out usable facts.
			.from(sql`${index}`)
			.crossJoin(sql`${memoryFacts} NOT INDEXED`)
			.where(
				and(
					eligible(db, scope),
					sql`${memoryFacts}.rowid = ${index}.rowid`,
					sql`${index} MATCH ${match}`,
					sql`${index}.organization_id = ${scope.organizationId}`,
					sql`${index}.rank MATCH 'bm25(0,0,1,2)'`,
				),
			)
			.orderBy(sql`${index}.rank`)
			.limit(40)
	);
}
