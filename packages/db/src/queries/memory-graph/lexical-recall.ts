import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { memoryEntities, memoryFacts } from "../../schema-pg/core";

import type { DbQueryClient } from "../../query-client";

import { normalizeTenantScope } from "../../tenant-scope";
import {
	lexicalProbes,
	recallTerms,
	weighLexicalTerms,
	type WeightedTerm,
} from "./lexical-recall-terms";
import { describeLexicalTerms, tsTerms, tsText } from "./postgres-lexical-pool";
import {
	eligible,
	eligibleColumns,
	POSTGRES_RECALL_CANDIDATES,
	POSTGRES_RECALL_POOL,
	recallableColumns,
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
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const parsed = recallTerms(query);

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
		weighted: WeightedTerm[],
		remainingMs: number | undefined,
	): Promise<RecallCandidate[]> => {
		const match = tsTerms(weighted.map(({ term }) => term));
		// ts_rank alone does not know that "postgres" says more than "decide".
		// Rank each word by itself and add the ranks up by how rare it is.
		const rankOf = (vector: SQL) =>
			sql<number>`(${sql.join(
				weighted.map(
					({ term, weight }) =>
						sql`${weight}::float8 * ts_rank(${vector}, ${tsTerms([term])})`,
				),
				sql` + `,
			)})`;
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
		const entityRank = rankOf(sql`${entityPool.vector}`);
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
				rank: sql<number | null>`NULL::float8`.as("arm_rank"),
				name: sql<string | null>`ranked_mentions.name`.as("arm_name"),
			})
			.from(rankedMentions).crossJoin(sql`LATERAL (
					SELECT m.source_fact_id FROM memory_entity_mentions m
					WHERE m.organization_id = ${organizationId} AND m.id = ranked_mentions.mention_id
					OFFSET 0
				) AS matched_mention`);

		// One bounded read per word and per pair of rare words. A single read
		// for "any of these words" filled its limit with whatever matched the
		// commonest one, so a full sentence found none of the facts it asked
		// about (26 Dec 2026). The reads share POSTGRES_RECALL_POOL index rows.
		// Stays raw: Drizzle's $with cannot emit AS MATERIALIZED, which plans
		// each match for all rows (the GIN bitmap) while the LIMIT stops it
		// early. With the LIMIT in the same query level, Postgres chose a
		// sequential scan that parsed every fact's text until enough matched.
		const probes = lexicalProbes(weighted);
		const probeRows = Math.floor(POSTGRES_RECALL_POOL / probes.length);
		const probeMatch = (vectorMatch: SQL) =>
			db
				.select({
					factId: sql<string>`${memoryFacts.id}`.as("probe_fact_id"),
					eligible: sql<boolean>`(${eligibleColumns(db, scope)})`.as(
						"probe_eligible",
					),
				})
				.from(memoryFacts)
				.where(
					and(
						eq(memoryFacts.organizationId, organizationId),
						recallableColumns(),
						vectorMatch,
					),
				);
		// A separate indexable branch keeps historical rows searchable during
		// the vector backfill: a single OR was rechecked on every row.
		const probeMatches = probeMatch(
			sql`${storedVector} @@ probe.query`,
		).unionAll(
			probeMatch(
				sql`${storedVector} IS NULL AND ${fallbackVector} @@ probe.query`,
			),
		);
		// Long texts store their vector out of line, so choose the candidates
		// from the probes that found them and rank only those.
		const contentArm = db
			.select({
				factId: sql<string>`probed.fact_id`.as("fact_id"),
				rank: sql<number | null>`content_rank.rank`.as("arm_rank"),
				name: sql<string | null>`NULL::text`.as("arm_name"),
			})
			.from(sql`(
				SELECT hit.probe_fact_id AS fact_id, max(probe.weight) AS weight
				FROM (
					SELECT to_tsquery('simple', words) AS query, weight
					FROM unnest(
						${sql.param(probes.map(({ terms }) => tsText(terms, "&")))}::text[],
						${sql.param(probes.map(({ weight }) => weight))}::float8[]
					) AS asked(words, weight)
				) AS probe
				CROSS JOIN LATERAL (
					WITH hits AS MATERIALIZED (${probeMatches})
					SELECT probe_fact_id FROM (
						SELECT probe_fact_id, probe_eligible FROM hits LIMIT ${probeRows}
					) AS pool WHERE probe_eligible
				) AS hit
				GROUP BY hit.probe_fact_id
				ORDER BY weight DESC, fact_id
				LIMIT ${POSTGRES_RECALL_CANDIDATES}
			) AS probed`)
			.crossJoin(sql`LATERAL (
				SELECT ${rankOf(sql`parsed.vector`)} AS rank FROM (
					SELECT (${contentVector}) || ''::tsvector AS vector FROM ${memoryFacts}
					WHERE ${memoryFacts.id} = probed.fact_id OFFSET 0
				) AS parsed
				OFFSET 0
			) AS content_rank`)
			.orderBy(desc(sql`content_rank.rank`), sql`probed.fact_id`)
			.limit(LEXICAL_RECALL_ARM_CANDIDATES);
		const candidates = contentArm.unionAll(entityIds);
		// Group names once with the candidate IDs instead of joining back to
		// ranked entities for each fact. string_agg keeps repeated mentions
		// and ignores the content arm's nulls, so content-only hits reuse rank.
		// A name counts twice a mention in the text ('C'). As 'A' it counted
		// ten times, so every fact about a common name beat the subject.
		const score = sql<number>`CASE WHEN lexical_candidates.names IS NULL
				THEN lexical_candidates.arm_rank
				ELSE ${rankOf(sql`(${contentVector} || setweight(to_tsvector('simple', lexical_candidates.names), 'C'))`)} END`;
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
			.with(rankedEntities)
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
	const only = (term: string): WeightedTerm => ({ term, weight: 1 });
	if (parsed.length < 2) return search(parsed.map(only), budgetMs);
	const described = await describeLexicalTerms(
		db,
		scope,
		parsed,
		contentVector,
		budgetMs === undefined ? undefined : Math.min(100, budgetMs / 4),
	);
	const kept = weighLexicalTerms(described);
	const rows = await search(kept, left());
	if (rows.length || kept.length === parsed.length) return rows;
	// No eligible fact holds the rare words. Search the words left out.
	const words = new Set(kept.map(({ term }) => term));
	const others = described.filter(({ term }) => !words.has(term));
	return search(weighLexicalTerms(others), left());
}
