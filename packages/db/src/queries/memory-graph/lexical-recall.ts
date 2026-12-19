import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { unionAll as pgUnionAll } from "drizzle-orm/pg-core";
import type { union as sqliteUnion } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { memoryEntities as d1MemoryEntities } from "../../schema/memory-entities";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { normalizeTenantScope } from "../../tenant-scope";
import {
	recallTerms,
	selectLexicalTerms,
	selectPostgresLexicalTerms,
} from "./lexical-recall-terms";
import {
	eligible,
	eligibleColumns,
	POSTGRES_RECALL_CANDIDATES,
	POSTGRES_RECALL_POOL,
	withinBudget,
} from "./recall-query";
import type { RecallCandidate, RecallScope } from "./recall-types";

/**
 * Lexical candidates each arm passes to the full eligibility check and
 * combined scoring, which read several index pages per fact. Arms keep their
 * best matches by content or name rank; the final limit of 40 is unchanged.
 */
const LEXICAL_RECALL_ARM_CANDIDATES = 64;
const LEXICAL_RECALL_DENSITY_SAMPLE = 32;

function tsTerms(terms: string[]): SQL {
	return sql`to_tsquery('simple', ${terms.map((term) => "'" + term.replaceAll("'", "''") + "'").join(" | ")})`;
}

function postgresLexicalPool(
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
async function samplePostgresLexicalMatches(
	db: DbQueryClient,
	scope: RecallScope,
	terms: string[],
	contentVector: SQL,
	budgetMs: number | undefined,
): Promise<number[] | undefined> {
	const sample = postgresLexicalPool(
		db,
		scope,
		contentVector,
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

export async function lexicalRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
	budgetMs?: number,
): Promise<RecallCandidate[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const parsed = recallTerms(query);
	if (coreStore(db) === "postgres") {
		if (!parsed.length || (budgetMs !== undefined && budgetMs <= 0)) return [];
		// Keep the migration-owned vector out of ordinary fact projections. The
		// fallback expression still matches idx_memory_facts_recall_content_gin.
		const storedVector = sql`"memory_facts"."recall_vector"`;
		const fallbackVector = sql`to_tsvector('simple', coalesce(${memoryFacts.summary}, '') || E'\\n' || ${memoryFacts.content})`;
		const contentVector = sql`coalesce(${storedVector}, ${fallbackVector})`;
		const started = Date.now();
		const left = () =>
			budgetMs === undefined ? undefined : budgetMs - (Date.now() - started);
		const search = async (
			terms: string[],
			remainingMs: number | undefined,
			sampledDense?: boolean,
			densePool = POSTGRES_RECALL_CANDIDATES,
		): Promise<RecallCandidate[]> => {
			const match = tsTerms(terms);
			// The full vector @@ match decomposes into a content match or an
			// entity-name match, so candidates come from two bounded arms instead of
			// ranking every organization fact: the GIN content index, and entity
			// names resolved entity-first through idx_memory_entities_recall_name_gin.
			// The outer query checks full eligibility and ranks the combined hits.
			const entity = coreTable(db, d1MemoryEntities);
			const organizationId = scope.organizationId;
			const nameVector = sql`to_tsvector('simple', ${entity.displayName})`;
			// Keep the indexed predicate on the base table. Materializing the
			// match separately lets Postgres plan it without a LIMIT, and the
			// consumer stops fetching names before ts_rank runs on the pool.
			const matchingEntities = db
				.select({
					entityId: sql<string>`${entity.id}`.as("matching_entity_id"),
					vector: nameVector.as("matching_entity_vector"),
					name: sql<string>`${entity.displayName}`.as("matching_entity_name"),
				})
				.from(entity)
				.where(
					and(
						eq(entity.organizationId, organizationId),
						sql`${entity.status} = 'active'`,
						sql`${nameVector} @@ ${match}`,
					),
				);
			const entityRank = sql<number>`ts_rank(entity_pool.name_vector, ${match})`;
			const rankedEntities = db.$with("ranked_entities").as(
				db
					.select({
						entityId: sql<string>`entity_pool.id`.as("ranked_entity_id"),
						rank: entityRank.as("ranked_entity_rank"),
						name: sql<string>`entity_pool.name`.as("ranked_entity_name"),
					})
					.from(
						sql`(WITH matching_entities AS MATERIALIZED (${matchingEntities})
							SELECT matching_entity_id, matching_entity_vector, matching_entity_name FROM matching_entities
							LIMIT ${POSTGRES_RECALL_CANDIDATES}
						) AS entity_pool(id, name_vector, name)`,
					),
			);
			// Walk names best first so the LIMIT stops after the first few. Over
			// the unordered CTE, Postgres read the resolutions of all 128 names
			// and sorted them: about 6,800 of the 8,200 buffers an empty search
			// with common words read (19 Dec 2026). The ordered subquery keeps
			// its sort, and an incremental sort orders each name's mentions.
			const entitiesByRank = db
				.select({
					entityId: rankedEntities.entityId,
					rank: rankedEntities.rank,
				})
				.from(rankedEntities)
				.orderBy(desc(rankedEntities.rank), rankedEntities.entityId)
				.as("entities_by_rank");
			const rankedMentions = db
				.select({
					mentionId: sql<string>`entity_resolutions.mention_id`.as(
						"mention_id",
					),
				})
				.from(entitiesByRank)
				.crossJoin(sql`LATERAL (
					SELECT r.mention_id FROM memory_entity_resolutions r
					WHERE r.organization_id = ${organizationId} AND r.entity_id = ${entitiesByRank.entityId}
					AND r.status = 'active' AND r.valid_to IS NULL
					ORDER BY r.mention_id LIMIT ${LEXICAL_RECALL_ARM_CANDIDATES}
				) AS entity_resolutions`)
				.orderBy(
					desc(entitiesByRank.rank),
					entitiesByRank.entityId,
					sql`entity_resolutions.mention_id`,
				)
				.limit(LEXICAL_RECALL_ARM_CANDIDATES)
				.as("ranked_mentions");
			// Limit the resolution stream before fetching mention rows.
			const entityArm = db
				.select({
					factId: sql<string>`matched_mention.source_fact_id`.as("fact_id"),
				})
				.from(rankedMentions).crossJoin(sql`LATERAL (
					SELECT m.source_fact_id FROM memory_entity_mentions m
					WHERE m.organization_id = ${organizationId} AND m.id = ${rankedMentions.mentionId}
					OFFSET 0
				) AS matched_mention`);
			const union = pgUnionAll as unknown as typeof sqliteUnion;
			let candidates;
			let density;
			let entityHits;
			let dense: SQL | undefined;
			if (sampledDense === undefined) {
				// Single-term searches can choose the plan in the ranked
				// statement without a separate round trip.
				const sample = postgresLexicalPool(
					db,
					scope,
					contentVector,
					LEXICAL_RECALL_DENSITY_SAMPLE,
				);
				density = db.$with("lexical_density").as(
					db
						.select({
							dense:
								sql<boolean>`count(*) > 0 AND count(*) FILTER (WHERE ${sample.contentVector} @@ ${match}) * 2 >= count(*)`.as(
									"dense",
								),
						})
						.from(sample),
				);
				dense = sql`(${db.select({ dense: density.dense }).from(density)})`;
			}
			// Read a bounded number of index matches before ranking them. With
			// the LIMIT in the same query level, Postgres chose a sequential scan
			// that parsed every fact's text until enough matched. Stays raw:
			// Drizzle's $with cannot emit AS MATERIALIZED, which plans the match
			// read for all rows (the GIN bitmap) while the LIMIT stops it early.
			// The pool limit counts ineligible matches too, so a term held mostly
			// by archived, private or stale facts stops after POSTGRES_RECALL_POOL
			// rows. With archived_at IS NULL in the match, Postgres read a term
			// common in archived facts through the partial index of live facts
			// and tested every live fact's vector before the LIMIT could stop it.
			// Long texts store their vector out of line, and every read of it
			// fetches and decompresses it again. Only eligible rows are ranked,
			// and each branch's match is its index condition alone: a single OR
			// with the backfill branch was rechecked on every row (18 Dec 2026).
			const sparseMatch = (vectorMatch: SQL) =>
				db
					.select({
						factId: sql<string>`${memoryFacts.id}`.as("sparse_fact_id"),
						eligible: sql<boolean>`(${eligibleColumns(db, scope)})`.as(
							"sparse_eligible",
						),
						rank: sql<number>`CASE WHEN ${eligibleColumns(db, scope)}
							THEN ts_rank(${contentVector}, ${match}) END`.as("sparse_rank"),
					})
					.from(memoryFacts)
					.where(
						and(
							dense && sql`NOT ${dense}`,
							eq(memoryFacts.organizationId, organizationId),
							vectorMatch,
						),
					);
			// Use the stored-vector GIN index for populated rows. A separate
			// indexable branch keeps historical rows searchable during backfill.
			const sparseMatches = union(
				sparseMatch(sql`${storedVector} @@ ${match}`),
				sparseMatch(
					sql`${storedVector} IS NULL AND ${fallbackVector} @@ ${match}`,
				),
			);
			const sparseArm = db
				.select({ factId: sql<string>`sparse_matches.fact_id`.as("fact_id") })
				.from(
					sql`(WITH sparse_hits AS MATERIALIZED (${sparseMatches})
					SELECT sparse_fact_id, sparse_eligible, sparse_rank FROM sparse_hits LIMIT ${POSTGRES_RECALL_POOL}
					) AS sparse_matches(fact_id, eligible, rank)`,
				)
				.where(sql`sparse_matches.eligible`)
				.orderBy(desc(sql`sparse_matches.rank`), sql`sparse_matches.fact_id`)
				.limit(LEXICAL_RECALL_ARM_CANDIDATES);
			const parsedFacts = postgresLexicalPool(
				db,
				scope,
				contentVector,
				densePool,
			);
			const denseArm = db
				.select({ factId: sql<string>`${parsedFacts.factId}`.as("fact_id") })
				.from(parsedFacts)
				.where(and(dense, sql`${parsedFacts.contentVector} @@ ${match}`))
				.orderBy(
					desc(sql`ts_rank(${parsedFacts.contentVector}, ${match})`),
					parsedFacts.factId,
				)
				.limit(LEXICAL_RECALL_ARM_CANDIDATES);
			// For an OR of simple words, a name can affect ts_rank only if
			// it matched this arm. Compound terms can split into phrases
			// whose individual lexemes still contribute to the score.
			if (terms.every((term) => /^[\p{L}\p{N}]+$/u.test(term)))
				entityHits = db.$with("entity_hits").as(entityArm);
			const entityIds = entityHits
				? db.select({ factId: entityHits.factId }).from(entityHits)
				: entityArm;
			candidates =
				sampledDense === undefined
					? union(sparseArm, denseArm, entityIds)
					: sampledDense
						? union(denseArm, entityIds)
						: union(sparseArm, entityIds);
			// Qualify outer references in the name lookup. Drizzle can leave
			// selected columns unqualified when the query includes a CTE.
			const nameScore = (names: SQL, entities?: SQL) =>
				sql<number>`ts_rank(${contentVector} || setweight(to_tsvector('simple', coalesce((
			SELECT string_agg(${names}, ' ') FROM memory_entity_mentions m
			JOIN memory_entity_resolutions r ON r.mention_id = m.id AND r.organization_id = memory_facts.organization_id AND r.status = 'active' AND r.valid_to IS NULL
			${entities ?? sql``}
			WHERE m.source_fact_id = memory_facts.id AND m.organization_id = memory_facts.organization_id
		), '')), 'A'), ${match})`;
			const combinedScore = nameScore(
				sql`ent.display_name`,
				sql`JOIN memory_entities ent ON ent.id = r.entity_id AND ent.organization_id = memory_facts.organization_id AND ent.status = 'active'`,
			);
			// Either cap can omit matching names for content candidates. Only
			// skip their entity scoring if both reads had room for all matches.
			// An OR of words ranks only the names that hold one of them, so when
			// ranked_entities holds every matching name, score from it instead
			// of fetching each linked entity row. A lookup per resolution keeps
			// the walk fact-first: as a join, Postgres read every resolution of
			// the ranked entities for each fact.
			const score = entityHits
				? sql<number>`CASE WHEN (SELECT count(*) FROM ${rankedEntities}) >= ${POSTGRES_RECALL_CANDIDATES}
					THEN ${combinedScore}
					WHEN (SELECT count(*) FROM ${entityHits}) >= ${LEXICAL_RECALL_ARM_CANDIDATES}
					OR ${memoryFacts.id} IN (SELECT fact_id FROM ${entityHits})
					THEN ${nameScore(
						sql`(SELECT ${rankedEntities.name} FROM ${rankedEntities} WHERE ${rankedEntities.entityId} = r.entity_id)`,
					)} ELSE ts_rank(${contentVector}, ${match}) END`
				: combinedScore;
			// Keep the bounded arms on the driver side of the join. With
			// id = ANY(ARRAY(...)), Postgres chose the organization's live-rank
			// index and checked candidates while walking tenant facts; distinct
			// arm IDs are few enough to drive primary-key lookups instead.
			const candidateIds = db
				.selectDistinct({
					factId: sql<string>`lexical_candidate_ids.fact_id`.as("fact_id"),
				})
				.from(
					sql`unnest(ARRAY(${candidates})) AS lexical_candidate_ids(fact_id)`,
				)
				.as("lexical_candidates");
			const ranked = db
				.with(
					...(density ? [density] : []),
					rankedEntities,
					...(entityHits ? [entityHits] : []),
				)
				.select({
					factId: candidateIds.factId,
					score: sql<number>`ranked_fact.lexical_score`,
				})
				.from(candidateIds)
				// Keep the full eligibility check and vector scoring on fact ID
				// seeks, even when the planner expects a large tenant match.
				.crossJoin(sql`LATERAL (
					SELECT ${score} AS lexical_score FROM memory_facts
					WHERE ${memoryFacts.id} = ${candidateIds.factId} AND ${eligible(db, scope)}
					OFFSET 0
				) AS ranked_fact`)
				.orderBy(desc(sql`ranked_fact.lexical_score`), candidateIds.factId)
				.limit(40);
			return withinBudget(db, ranked, remainingMs);
		};
		if (parsed.length < 2) return search(parsed, budgetMs);
		const matches = await samplePostgresLexicalMatches(
			db,
			scope,
			parsed,
			contentVector,
			budgetMs === undefined ? undefined : Math.min(100, budgetMs / 4),
		);
		if (!matches) return search(parsed, left());
		// The sample includes every live row up to its limit, even misses.
		// An empty sample means there are no facts to rank via either arm.
		if (!matches.length) return [];
		const searchSampled = (terms: string[]) => {
			const termMask = terms.reduce(
				(mask, term) => mask | (1 << parsed.indexOf(term)),
				0,
			);
			const hits = matches.filter((mask) => (mask & termMask) !== 0).length;
			return search(terms, left(), hits > 0 && hits * 2 >= matches.length);
		};
		const rare = selectPostgresLexicalTerms(parsed, matches);
		if (rare.length === parsed.length) return searchSampled(parsed);
		// If the rarer terms match no eligible fact, retry with all terms, but
		// rank only the facts the sample just read: the retry runs on what is
		// left of the budget. Some term hit at least two sampled facts, or every
		// term would have counted as rare. The density test cannot choose this
		// plan: ineligible sampled facts count as misses, and with most live
		// facts stale the full sparse search ran instead. Most search timeouts
		// on 18 Dec 2026 were that retry, in searches that then returned nothing.
		const rows = await searchSampled(rare);
		return rows.length
			? rows
			: search(parsed, left(), true, LEXICAL_RECALL_DENSITY_SAMPLE);
	}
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
