import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { memoryEntities, memoryFacts } from "../../schema-pg/tables/memory";

import type { DbQueryClient } from "../../query-client";

import { normalizeTenantScope } from "../../tenant-scope";
import {
	recallTerms,
	selectPostgresLexicalTerms,
	withoutEverydayWords,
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
	notWaitingRule,
	notHeld,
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
/** Confirmed team memories placed ahead of the other lexical matches. */
const CONFIRMED_FIRST = 3;

export async function lexicalRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
	budgetMs?: number,
): Promise<RecallCandidate[]> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	// Everyday words match most of the memory and fill the bounded reads before
	// the facts about the question's subject are reached.
	const parsed = withoutEverydayWords(recallTerms(query));

	if (!parsed.length || (budgetMs !== undefined && budgetMs <= 0)) return [];
	// Keep the migration-owned vector out of ordinary fact projections. The
	// fallback expression still matches idx_memory_facts_recall_content_gin.
	const storedVector = sql`"memory_facts"."recall_vector"`;
	const fallbackVector = sql`to_tsvector('simple', coalesce(${memoryFacts.summary}, '') || E'\\n' || ${memoryFacts.content})`;
	const contentVector = sql`coalesce(${storedVector}, ${fallbackVector})`;
	const started = Date.now();
	const left = () =>
		budgetMs === undefined ? undefined : budgetMs - (Date.now() - started);
	// Automatic notes outnumber the memories a person confirmed for the whole
	// organization by far and fill the bounded reads below, so a full question
	// missed the one that answers it. Read those few on their own, through
	// idx_memory_facts_visibility_policy_updated, and put one first only when it
	// holds one of the question's rarer words, and at least two and half of all.
	const confirmedPool = db
		.select({
			factId: sql<string>`${memoryFacts.id}`.as("confirmed_fact_id"),
			vector: sql`(${contentVector}) || ''::tsvector`.as("confirmed_vector"),
		})
		.from(memoryFacts)
		.where(
			and(
				sql`${memoryFacts.visibility} IN ('org', 'shared') AND ${memoryFacts.reviewStatus} = 'confirmed'`,
				eligibleColumns(db, scope),
				notHeld(),
			),
		)
		.limit(POSTGRES_RECALL_POOL)
		.as("confirmed_pool");
	const wordsHeld = sql<number>`(${sql.join(
		parsed.map(
			(term) => sql`(${confirmedPool.vector} @@ ${tsTerms([term])})::integer`,
		),
		sql` + `,
	)})`;
	const confirmedArm = (match: SQL) =>
		db
			.select({
				factId: sql<string>`${confirmedPool.factId}`.as("fact_id"),
				// ts_rank stays below 1, so these sort ahead of every other match.
				rank: sql<number | null>`(1 + ${wordsHeld})::real`.as("arm_rank"),
				name: sql<string | null>`NULL::text`.as("arm_name"),
			})
			.from(confirmedPool)
			.where(
				sql`${confirmedPool.vector} @@ ${match} AND ${wordsHeld} >= ${Math.max(2, Math.ceil(parsed.length / 2))}`,
			)
			.orderBy(desc(wordsHeld), confirmedPool.factId)
			.limit(CONFIRMED_FIRST);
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
		// idx_memory_entities_recall_pool holds every column read here. Without
		// it each of the 512 names was its own heap page, and on a cold cache
		// that alone could spend the arm budget (57014 on 24 Dec 2026). A new
		// column in this pool must join the index.
		const entity = memoryEntities;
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
					entityId: sql<string>`${entityPool.entityId}`.as("ranked_entity_id"),
					rank: entityRank.as("ranked_entity_rank"),
					name: sql<string>`${entityPool.name}`.as("ranked_entity_name"),
				})
				.from(entityPool)
				.where(sql`${entityPool.vector} @@ ${match}`)
				.orderBy(entityPool.entityId)
				.limit(POSTGRES_RECALL_CANDIDATES),
		);
		// A LIMIT above the join can still sort 128 × 64 resolutions. Walk
		// the ranked names with a shared quota so each index lookup reads
		// only the remaining slots, even if PostgreSQL changes its sort plan.
		const rankedMentions = sql`(
				WITH RECURSIVE ordered_entities AS MATERIALIZED (
					SELECT ranked_entity_id, ranked_entity_name,
						row_number() OVER (ORDER BY ranked_entity_rank DESC, ranked_entity_id) AS position
					FROM ${rankedEntities}
				), mention_walk (position, name, mention_ids, remaining) AS (
					SELECT 0::bigint, NULL::text, ARRAY[]::text[], ${LEXICAL_RECALL_ARM_CANDIDATES}::integer
					UNION ALL
					SELECT e.position, e.ranked_entity_name, mentions.ids,
						walk.remaining - cardinality(mentions.ids)
					FROM mention_walk AS walk
					JOIN ordered_entities AS e ON e.position = walk.position + 1
					CROSS JOIN LATERAL (
						SELECT ARRAY(
							SELECT r.mention_id FROM memory_entity_resolutions AS r
							WHERE r.organization_id = ${organizationId} AND r.entity_id = e.ranked_entity_id
								AND r.status = 'active' AND r.valid_to IS NULL
							ORDER BY r.mention_id LIMIT walk.remaining
						) AS ids
						OFFSET 0
					) AS mentions
					WHERE walk.remaining > 0
				)
				SELECT walk.name, mention.mention_id
				FROM mention_walk AS walk
				CROSS JOIN LATERAL unnest(walk.mention_ids) AS mention(mention_id)
			) AS ranked_mentions`;
		// Limit the resolution stream before fetching mention rows.
		const entityIds = db
			.select({
				factId: sql<string>`matched_mention.source_fact_id`.as("fact_id"),
				rank: sql<number | null>`NULL::real`.as("arm_rank"),
				name: sql<string | null>`ranked_mentions.name`.as("arm_name"),
			})
			.from(rankedMentions).crossJoin(sql`LATERAL (
					SELECT m.source_fact_id FROM memory_entity_mentions m
					WHERE m.organization_id = ${organizationId} AND m.id = ranked_mentions.mention_id
					OFFSET 0
				) AS matched_mention`);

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
						notWaitingRule(),
						vectorMatch,
					),
				);
		// Use the stored-vector GIN index for populated rows. A separate
		// indexable branch keeps historical rows searchable during backfill.
		const sparseMatches = sparseMatch(
			sql`${storedVector} @@ ${match}`,
		).unionAll(
			sparseMatch(
				sql`${storedVector} IS NULL AND ${fallbackVector} @@ ${match}`,
			),
		);
		const sparseArm = db
			.select({
				factId: sql<string>`sparse_matches.fact_id`.as("fact_id"),
				rank: sql<number | null>`sparse_matches.rank`.as("arm_rank"),
				name: sql<string | null>`NULL::text`.as("arm_name"),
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
				name: sql<string | null>`NULL::text`.as("arm_name"),
			})
			.from(parsedFacts)
			.where(and(dense, sql`${parsedFacts.contentVector} @@ ${match}`))
			.orderBy(desc(denseRank), parsedFacts.factId)
			.limit(LEXICAL_RECALL_ARM_CANDIDATES);
		candidates =
			sampledDense === undefined
				? sparseArm.unionAll(denseArm).unionAll(entityIds)
				: sampledDense
					? denseArm.unionAll(entityIds)
					: sparseArm.unionAll(entityIds);
		if (parsed.length > 1)
			candidates = candidates.unionAll(confirmedArm(match));
		// Group names once with the candidate IDs instead of joining back to
		// ranked entities for each fact. string_agg keeps repeated mentions
		// and ignores the content arms' nulls, so content-only hits reuse rank.
		const score = sql<number>`CASE WHEN lexical_candidates.names IS NULL
				THEN lexical_candidates.arm_rank
				ELSE greatest(lexical_candidates.arm_rank, ts_rank(${contentVector} || setweight(to_tsvector('simple', lexical_candidates.names), 'A'), ${match})) END`;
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
				names: sql<
					string | null
				>`string_agg(lexical_candidate_ids.arm_name, ' ')`.as("names"),
			})
			.from(sql`(${candidates}) AS lexical_candidate_ids`)
			.groupBy(sql`lexical_candidate_ids.fact_id`)
			.as("lexical_candidates");
		const ranked = db
			.with(...(density ? [density] : []), rankedEntities)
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
