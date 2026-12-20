import { and, desc, eq, sql, type SQL } from "drizzle-orm";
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
	LEXICAL_RECALL_DENSITY_SAMPLE,
	postgresLexicalPool,
	samplePostgresLexicalMatches,
	tsTerms,
} from "./postgres-lexical-pool";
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
			// Limit the tenant's (organization_id, id) index walk before
			// parsing names. A limit on matches alone still lets a global GIN
			// bitmap or a tenant scan grow with the corpus. Inactive rows count
			// toward the read limit but contribute no vector. Partial names
			// outside the pool can be missed; the graph arm seeks exact names
			// independently of this pool.
			const entity = coreTable(db, d1MemoryEntities);
			const organizationId = scope.organizationId;
			const entityPool = db
				.select({
					entityId: sql<string>`${entity.id}`.as("pool_entity_id"),
					name: sql<string>`${entity.displayName}`.as("pool_entity_name"),
					vector: sql`CASE WHEN ${entity.status} = 'active'
						THEN to_tsvector('simple', ${entity.displayName}) END`.as(
						"name_vector",
					),
				})
				.from(entity)
				.where(eq(entity.organizationId, organizationId))
				.orderBy(entity.id)
				.limit(POSTGRES_RECALL_POOL)
				.as("entity_pool");
			const entityRank = sql<number>`ts_rank(${entityPool.vector}, ${match})`;
			const rankedEntities = db.$with("ranked_entities").as(
				db
					.select({
						entityId: sql<string>`${entityPool.entityId}`.as(
							"ranked_entity_id",
						),
						rank: entityRank.as("ranked_entity_rank"),
						name: sql<string>`${entityPool.name}`.as("ranked_entity_name"),
					})
					.from(entityPool)
					.where(sql`${entityPool.vector} @@ ${match}`)
					.orderBy(entityPool.entityId)
					.limit(POSTGRES_RECALL_CANDIDATES),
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
					entityId: sql<string>`${entitiesByRank.entityId}`.as(
						"mention_entity_id",
					),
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
					entityId: sql<string>`${rankedMentions.entityId}`.as("hit_entity_id"),
				})
				.from(rankedMentions).crossJoin(sql`LATERAL (
					SELECT m.source_fact_id FROM memory_entity_mentions m
					WHERE m.organization_id = ${organizationId} AND m.id = ${rankedMentions.mentionId}
					OFFSET 0
				) AS matched_mention`);
			const union = pgUnionAll as unknown as typeof sqliteUnion;
			const entityHits = db.$with("entity_hits").as(entityArm);
			let candidates;
			let density;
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
			// The CTE ranks each row as the scan pulls it, so stop pulling at
			// POSTGRES_RECALL_CANDIDATES eligible rows. Ranking every eligible row
			// of the pool read out-of-line vectors for about a third of the
			// statement's buffers locally, and the statement still stopped at its
			// budget in production (20 Dec 2026).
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
				.select({
					factId: sql<string>`sparse_matches.fact_id`.as("fact_id"),
					rank: sql<number | null>`sparse_matches.rank`.as("arm_rank"),
				})
				.from(
					sql`(WITH sparse_hits AS MATERIALIZED (${sparseMatches})
					SELECT sparse_fact_id, sparse_rank FROM (
						SELECT sparse_fact_id, sparse_eligible, sparse_rank FROM sparse_hits LIMIT ${POSTGRES_RECALL_POOL}
					) AS sparse_pool WHERE sparse_eligible LIMIT ${POSTGRES_RECALL_CANDIDATES}
					) AS sparse_matches(fact_id, rank)`,
				)
				.orderBy(desc(sql`sparse_matches.rank`), sql`sparse_matches.fact_id`)
				.limit(LEXICAL_RECALL_ARM_CANDIDATES);
			// Matches are tested and then ranked: decompress each vector once.
			const parsedFacts = postgresLexicalPool(
				db,
				scope,
				sql`(${contentVector}) || ''::tsvector`,
				densePool,
			);
			const denseRank = sql<
				number | null
			>`ts_rank(${parsedFacts.contentVector}, ${match})`;
			const denseArm = db
				.select({
					factId: sql<string>`${parsedFacts.factId}`.as("fact_id"),
					rank: denseRank.as("arm_rank"),
				})
				.from(parsedFacts)
				.where(and(dense, sql`${parsedFacts.contentVector} @@ ${match}`))
				.orderBy(desc(denseRank), parsedFacts.factId)
				.limit(LEXICAL_RECALL_ARM_CANDIDATES);
			const entityIds = db
				.select({
					factId: entityHits.factId,
					rank: sql<number | null>`NULL::real`.as("arm_rank"),
				})
				.from(entityHits);
			candidates =
				sampledDense === undefined
					? union(sparseArm, denseArm, entityIds)
					: sampledDense
						? union(denseArm, entityIds)
						: union(sparseArm, entityIds);
			// Weight in only the names the entity arm linked to the fact, one
			// per linked mention. A name that holds no search term adds nothing
			// to ts_rank. Walking each candidate's mentions, resolutions and
			// entities for its other names read 18,000 of 21,000 buffers locally
			// when long facts had about 40 mentions each, and the statement kept
			// stopping at its budget in production (57014, 19 Dec 2026). A fact
			// linked to a matching name past the arm's caps ranks by content.
			// Any other fact keeps the content rank its arm already computed:
			// scoring it again read each long fact's out-of-line vector a second
			// time, and the statement still stopped at its budget in production
			// (20 Dec 2026). Qualify outer references: Drizzle can leave
			// selected columns unqualified when the query includes a CTE.
			const score = sql<number>`CASE WHEN memory_facts.id IN (SELECT entity_hits.fact_id FROM ${entityHits})
				THEN ts_rank(${contentVector} || setweight(to_tsvector('simple', (
					SELECT string_agg(ranked_entities.ranked_entity_name, ' ')
					FROM ${entityHits} JOIN ${rankedEntities} ON ranked_entities.ranked_entity_id = entity_hits.hit_entity_id
					WHERE entity_hits.fact_id = memory_facts.id
				)), 'A'), ${match}) ELSE lexical_candidates.arm_rank END`;
			// Keep the bounded arms on the driver side of the join. With
			// id = ANY(ARRAY(...)), Postgres chose the organization's live-rank
			// index and checked candidates while walking tenant facts; distinct
			// arm IDs are few enough to drive primary-key lookups instead.
			const candidateIds = db
				.select({
					factId: sql<string>`lexical_candidate_ids.fact_id`.as("fact_id"),
					rank: sql<number | null>`max(lexical_candidate_ids.arm_rank)`.as(
						"arm_rank",
					),
				})
				.from(sql`(${candidates}) AS lexical_candidate_ids`)
				.groupBy(sql`lexical_candidate_ids.fact_id`)
				.as("lexical_candidates");
			const ranked = db
				.with(...(density ? [density] : []), rankedEntities, entityHits)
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
