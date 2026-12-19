import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	and,
	desc,
	eq,
	exists,
	inArray,
	isNull,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import {
	alias as sqliteAlias,
	union as sqliteUnion,
} from "drizzle-orm/sqlite-core";
import { unionAll as pgUnionAll } from "drizzle-orm/pg-core";
import { coreTable } from "../../core-store/client";
import { withinStatementBudget } from "../../core-store/statement-budget";
import {
	coreStore,
	anyIds,
	jsonRead,
	sqliteIndexHint,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	memoryEntities as d1MemoryEntities,
	memoryEntityMentions as d1MemoryEntityMentions,
	memoryEntityResolutions as d1MemoryEntityResolutions,
} from "../../schema/memory-entities";
import { memoryEdges as d1MemoryEdges } from "../../schema/memory-edges";
import {
	memoryFacts as d1MemoryFacts,
	type MemoryFact,
} from "../../schema/memory-facts";
import { prefixedColumns } from "../../utils/select";
import { filterEvidenceBackedLessons } from "./agent-lesson-evidence";
import {
	selectLexicalTerms,
	selectPostgresLexicalTerms,
} from "./lexical-recall-terms";
import { DAY_MS, recallWindow } from "./recall-window";

export interface RecallScope extends TenantScope {
	tediId?: string;
	domainIds?: string[];
	factTypes?: string[];
	minConfidence?: number;
	includeGraphAnchors?: boolean;
	now?: string;
}
export interface RecallCandidate {
	factId: string;
	score: number;
}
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

function recallTime(db: object, value: SQL): SQL {
	return coreStore(db) === "postgres"
		? sql`CASE WHEN pg_input_is_valid((${value})::text, 'timestamp with time zone') THEN (${value})::timestamptz END`
		: sql`datetime(${value})`;
}

/**
 * A request instant (the recall clock, a window bound) as one typed parameter.
 * pg_input_is_valid is STABLE, so the guarded form runs again, parsing its type
 * name, for every row a predicate touches. Only a canonical toISOString()
 * value skips the guard; anything else keeps the NULL-on-invalid behavior.
 */
function recallInstant(db: object, value: string): SQL {
	return coreStore(db) === "postgres" && isCanonicalInstant(value)
		? sql`${value}::timestamptz`
		: recallTime(db, sql`${value}`);
}

function isCanonicalInstant(value: string): boolean {
	const time = Date.parse(value);
	return (
		/^\d{4}-/.test(value) &&
		Number.isFinite(time) &&
		new Date(time).toISOString() === value
	);
}

function factLookup(db: object): SQL {
	const facts = coreTable(db, d1MemoryFacts);
	return coreStore(db) === "postgres"
		? sql`${facts}`
		: sql`${facts} INDEXED BY sqlite_autoindex_memory_facts_1`;
}

/**
 * The per-row column checks of eligible(), without time parsing, metadata or
 * edge lookups. Postgres candidate arms apply them before their LIMIT: most
 * organization facts are archived or stale, and ranking those first filled
 * the capped arms with facts the final filter then dropped.
 */
function eligibleColumns(db: DbQueryClient, scope: RecallScope): SQL {
	const f = coreTable(db, d1MemoryFacts);
	return and(
		eq(f.organizationId, scope.organizationId),
		sql`${f.archivedAt} IS NULL`,
		sql`coalesce(${f.reviewStatus}, '') NOT IN ('restricted','rejected','superseded','stale','disputed')`,
		sql`(${f.visibility} IN ('org','shared') OR (${f.visibility} = 'private' AND ${f.tediId} = ${scope.tediId ?? ""}))`,
		sql`${f.confidence} >= ${scope.minConfidence ?? 0.3}`,
		scope.includeGraphAnchors
			? undefined
			: sql`coalesce(${f.memoryScope}, '') != 'graph' AND coalesce(${f.usePolicy}, '') != 'do_not_inject_automatically'`,
		scope.domainIds?.length
			? anyIds(db, f.domainId, scope.domainIds)
			: undefined,
		scope.factTypes?.length
			? anyIds(db, f.factType, scope.factTypes)
			: undefined,
	)!;
}

/** Applied before each arm's LIMIT, and again when hydrating external IDs. */
function eligible(db: DbQueryClient, scope: RecallScope): SQL {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const now = scope.now ?? new Date().toISOString();
	const f = memoryFacts;
	return and(
		eligibleColumns(db, scope),
		sql`coalesce(${jsonRead(db, f.metadata, ["learningFeed", "evidence", "state"])}, '') != 'held'`,
		sql`(${f.validTo} IS NULL OR ${recallTime(db, sql`${f.validTo}`)} > ${recallInstant(db, now)})`,
		sql`(${f.validFrom} IS NULL OR ${recallTime(db, sql`${f.validFrom}`)} <= ${recallInstant(db, now)})`,
		sql`(${jsonRead(db, f.metadata, ["expiresAt"])} IS NULL OR ${recallTime(db, jsonRead(db, f.metadata, ["expiresAt"]))} > ${recallInstant(db, now)})`,
		// Edge direction is newer/source -> older/target for supersedes. For a
		// contradiction either direction is allowed; actual validity time wins.
		// NOT INDEXED preserves rowid seeks from the incident-edge list; otherwise
		// selective relation estimates can make SQLite walk the type index instead.
		sql`NOT EXISTS (
			SELECT 1 FROM ${coreStore(db) === "postgres" ? sql`memory_edges e CROSS JOIN memory_facts newer` : sql`memory_edges e NOT INDEXED CROSS JOIN memory_facts newer INDEXED BY sqlite_autoindex_memory_facts_1`}
			WHERE ${
				coreStore(db) === "postgres"
					? sql`(e.source_fact_id = ${f.id} OR e.target_fact_id = ${f.id})
						AND e.relation_type IN ('supersedes', 'contradicts')`
					: sql`e.rowid IN (
				SELECT rowid FROM memory_edges INDEXED BY sqlite_autoindex_memory_edges_2 WHERE source_fact_id = ${f.id}
				UNION SELECT rowid FROM memory_edges INDEXED BY idx_memory_edges_target WHERE target_fact_id = ${f.id}
			)`
			}
			AND newer.organization_id = ${scope.organizationId}
			AND newer.id = CASE WHEN e.target_fact_id = ${f.id} THEN e.source_fact_id ELSE e.target_fact_id END
			AND ((e.relation_type = 'supersedes' AND e.target_fact_id = ${f.id})
			OR (e.relation_type = 'contradicts'
			AND newer.archived_at IS NULL AND (newer.valid_to IS NULL OR ${recallTime(db, sql`newer.valid_to`)} > ${recallInstant(db, now)})
			AND NOT EXISTS (SELECT 1 FROM memory_edges replacement WHERE replacement.relation_type = 'supersedes' AND replacement.source_fact_id = ${f.id} AND replacement.target_fact_id = newer.id)
			AND (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)} > ${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)}
			OR (${recallTime(db, sql`coalesce(newer.valid_from,newer.created_at)`)} = ${recallTime(db, sql`coalesce(${f.validFrom},${f.createdAt})`)} AND newer.id > ${f.id}))))
		)`,
	)!;
}

// Keep expensive ranking and expansion on bounded inputs. The result limit
// stays at 40 per arm so the fusion and hydration callers see the same shape.
const POSTGRES_RECALL_CANDIDATES = 128;
/**
 * Index rows an arm reads before checking eligibility columns. A LIMIT after
 * those filters bounds only the rows kept, so a date window or term held
 * mostly by private, stale or graph facts was read to its end. Both arms
 * kept stopping at their budget on 18 Dec 2026.
 */
const POSTGRES_RECALL_POOL = 4 * POSTGRES_RECALL_CANDIDATES;
/**
 * Lexical candidates each arm passes to the full eligibility check and
 * combined scoring, which read several index pages per fact. Arms keep their
 * best matches by content or name rank; the final limit of 40 is unchanged.
 */
const LEXICAL_RECALL_ARM_CANDIDATES = 64;
/** Rows sampled from each day adjacent to a date window, for UTC offsets. */
const POSTGRES_RECALL_EDGE_POOL = 32;
const LEXICAL_RECALL_DENSITY_SAMPLE = 32;

/**
 * Run one recall statement within `budgetMs` on Postgres. Recall callers stop
 * waiting at their budget, but the statement kept running and held the
 * request's connection: on 14 Dec 2026 abandoned recall arms ran for 11 s and
 * the search's own follow-up writes timed out waiting for a connection.
 * Recall statements read bounded rows, so JIT compilation cannot pay off: with
 * it forced on, compiling the lexical statement took 0.7-1.2 s on a local
 * Postgres 17, past the arm budget, and the read itself 10-20 ms.
 */
async function withinBudget<T>(
	db: DbQueryClient,
	query: Parameters<DbQueryClient["batch"]>[0][number] & PromiseLike<T[]>,
	budgetMs: number | undefined,
): Promise<T[]> {
	if (budgetMs !== undefined && budgetMs <= 0 && coreStore(db) === "postgres")
		return [];
	return withinStatementBudget(db, query, budgetMs, {
		serial: true,
		noJit: true,
	});
}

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

/** Every run of consecutive terms, joined by single spaces. */
function termRuns(terms: string[]): string[] {
	return terms.flatMap((_, start) =>
		terms
			.slice(start)
			.map((__, length) => terms.slice(start, start + length + 1).join(" ")),
	);
}

export async function graphRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
	budgetMs?: number,
): Promise<RecallCandidate[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const terms = recallTerms(query);
	if (!terms.length) return [];
	// Resolve entities from the query, then traverse one fact edge from their
	// accepted mentions. Every hop independently fences organization ownership.
	const ent = coreTable(db, d1MemoryEntities);
	const r = coreTable(db, d1MemoryEntityResolutions);
	const m = coreTable(db, d1MemoryEntityMentions);
	const seedEligibility = eligible(db, {
		...scope,
		domainIds: undefined,
		factTypes: undefined,
		includeGraphAnchors: true,
		minConfidence: 0,
	});
	if (coreStore(db) === "postgres") {
		const organizationId = scope.organizationId;
		// Cap the indexed resolution stream before fetching mentions or
		// deduplicating facts. Prolific entities need only one bounded probe.
		const seeds = db.$with("seeds").as(
			db
				.select({
					factId: sql<string>`mention.source_fact_id`.as("fact_id"),
				})
				.from(sql`(
					SELECT resolved.mention_id FROM ${ent}
					CROSS JOIN LATERAL (
						SELECT r.mention_id FROM memory_entity_resolutions r
						WHERE r.entity_id = ${ent.id} AND r.organization_id = ${organizationId}
						AND r.status = 'active' AND r.valid_to IS NULL
						ORDER BY r.mention_id LIMIT ${POSTGRES_RECALL_CANDIDATES}
					) AS resolved
					WHERE ${ent.organizationId} = ${organizationId} AND ${ent.status} = 'active'
					AND ${anyIds(db, ent.normalizedName, termRuns(terms))}
					LIMIT ${POSTGRES_RECALL_CANDIDATES}
				) AS seed_mentions`)
				.crossJoin(sql`LATERAL (
					SELECT source_fact_id FROM memory_entity_mentions
					WHERE id = seed_mentions.mention_id AND organization_id = ${organizationId}
					OFFSET 0
				) AS mention`)
				.crossJoin(sql`LATERAL (
					SELECT 1 FROM memory_facts
					WHERE ${memoryFacts.id} = mention.source_fact_id AND ${seedEligibility}
					OFFSET 0
				) AS eligible_seed`)
				.groupBy(sql`mention.source_fact_id`)
				.orderBy(sql`mention.source_fact_id`)
				.limit(40),
		);
		// Directional probes can stop on the source/target indexes. Bound each
		// direction across all seeds before the union deduplicates neighbors.
		const neighbors = (from: SQL, to: SQL) => sql`(
			SELECT neighbor.fact_id FROM ${seeds}
			CROSS JOIN LATERAL (
				SELECT ${to} AS fact_id FROM memory_edges
				WHERE ${from} = ${seeds.factId}
				LIMIT ${POSTGRES_RECALL_CANDIDATES}
			) AS neighbor
			LIMIT ${POSTGRES_RECALL_CANDIDATES}
		)`;
		return withinBudget(
			db,
			db
				.with(seeds)
				.select({
					factId: sql<string>`matched.fact_id`.as("graph_fact_id"),
					score: sql<number>`ranked_fact.confidence`
						.mapWith(Number)
						.as("graph_score"),
				})
				.from(sql`(
					SELECT ${seeds.factId} FROM ${seeds}
					UNION ${neighbors(sql`source_fact_id`, sql`target_fact_id`)}
					UNION ${neighbors(sql`target_fact_id`, sql`source_fact_id`)}
				) AS matched`)
				.crossJoin(sql`LATERAL (
					SELECT confidence FROM memory_facts
					WHERE ${memoryFacts.id} = matched.fact_id AND ${eligible(db, scope)}
					OFFSET 0
				) AS ranked_fact`)
				.orderBy(desc(sql`ranked_fact.confidence`), sql`matched.fact_id`)
				.limit(40),
			budgetMs,
		);
	}
	const seed = sqliteAlias(memoryFacts, "seed");
	const e = sqliteAlias(coreTable(db, d1MemoryEdges), "e");
	const seeds = db.$with("seeds").as(
		db
			.selectDistinct({
				factId: sql<string>`${m.sourceFactId}`.as("fact_id"),
			})
			.from(ent)
			.innerJoin(
				r,
				and(
					eq(r.entityId, ent.id),
					eq(r.organizationId, scope.organizationId),
					sql`${r.status} = 'active'`,
					isNull(r.validTo),
				),
			)
			.innerJoin(
				m,
				and(eq(m.id, r.mentionId), eq(m.organizationId, scope.organizationId)),
			)
			.innerJoin(
				seed,
				and(
					eq(seed.id, m.sourceFactId),
					eq(seed.organizationId, scope.organizationId),
				),
			)
			.where(
				and(
					eq(ent.organizationId, scope.organizationId),
					sql`${ent.status} = 'active'`,
					exists(
						db
							.select({ one: sql`1` })
							.from(memoryFacts)
							.where(and(eq(memoryFacts.id, seed.id), seedEligibility)),
					),
					sql`instr(${` ${terms.join(" ")} `}, ' ' || ${ent.normalizedName} || ' ') > 0`,
				),
			)
			.limit(40),
	);

	const matched = sqliteUnion(
		db.select({ factId: seeds.factId }).from(seeds),
		db
			.select({
				factId:
					sql<string>`CASE WHEN ${e.sourceFactId} = ${seeds.factId} THEN ${e.targetFactId} ELSE ${e.sourceFactId} END`.as(
						"fact_id",
					),
			})
			.from(seeds)
			.innerJoin(
				e,
				or(eq(e.sourceFactId, seeds.factId), eq(e.targetFactId, seeds.factId)),
			),
	);
	return withinBudget(
		db,
		db
			.with(seeds)
			.select({
				factId: sql<string>`${memoryFacts.id}`.as("graph_fact_id"),
				score: sql<number>`${memoryFacts.confidence}`.as("graph_score"),
			})
			.from(factLookup(db))
			// bound-params: matched is a subquery, not a bound list.
			.where(and(eligible(db, scope), inArray(memoryFacts.id, matched)))
			.orderBy(desc(memoryFacts.confidence), memoryFacts.id)
			.limit(40),
		budgetMs,
	);
}

export async function temporalRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
	budgetMs?: number,
): Promise<RecallCandidate[]> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const window = recallWindow(query, new Date(scope.now ?? Date.now()));
	if (!window) return [];
	const time = sql`coalesce(${memoryFacts.validFrom}, ${memoryFacts.createdAt})`;
	const now = scope.now ?? new Date().toISOString();
	const exactWindow = (instant: SQL) =>
		sql`${instant} >= ${recallInstant(db, window.from)} AND ${instant} < ${recallInstant(db, window.to)}`;
	if (coreStore(db) === "postgres") {
		// Cap the date index rows read (POSTGRES_RECALL_POOL), not just the
		// rows kept. Seek the requested UTC dates first, then sample each
		// adjacent day separately for offsets crossing midnight. A busy
		// adjacent day must not hide candidates inside the requested dates.
		const dayText = (value: string, days: number) =>
			new Date(Date.parse(value) + days * DAY_MS).toISOString().slice(0, 10);
		const fromDay = dayText(window.from, 0);
		const toDay = dayText(window.to, 0);
		const dates = (boundary: SQL) => {
			const indexedTime = sql`(${boundary}) COLLATE "C"`;
			const seek = (
				from: string,
				to: string,
				pool: number,
				ascending = false,
			) =>
				db
					.select({
						factId: sql<string>`${memoryFacts.id}`.as("fact_id"),
						startTime: time.as("start_time"),
						boundary: boundary.as("boundary"),
						eligible: sql<boolean>`(${eligibleColumns(db, scope)})`.as(
							"eligible",
						),
					})
					.from(memoryFacts)
					.where(
						and(
							eq(memoryFacts.organizationId, scope.organizationId),
							isNull(memoryFacts.archivedAt),
							sql`${indexedTime} >= ${from} AND ${indexedTime} < ${to}`,
						),
					)
					.orderBy(ascending ? indexedTime : desc(indexedTime))
					.limit(pool);
			return db
				.select({
					factId: sql<string>`date_pool.fact_id`.as("fact_id"),
					startTime: sql<string>`date_pool.start_time`.as("start_time"),
				})
				.from(sql`(
					(${seek(fromDay, toDay, POSTGRES_RECALL_POOL)})
					UNION ALL (${seek(dayText(window.from, -1), fromDay, POSTGRES_RECALL_EDGE_POOL)})
					UNION ALL (${seek(toDay, dayText(window.to, 1), POSTGRES_RECALL_EDGE_POOL, true)})
				) AS date_pool`)
				.where(
					and(
						sql`date_pool.eligible`,
						exactWindow(recallTime(db, sql`date_pool.boundary`)),
					),
				)
				.limit(POSTGRES_RECALL_CANDIDATES);
		};
		const starts = dates(time);
		const candidates =
			Date.parse(window.to) > Date.parse(now)
				? sql`(${starts}) UNION (${dates(sql`${memoryFacts.validTo}`)})`
				: sql`${starts}`;
		const started = recallTime(db, sql`recall_dates.start_time`);
		const decay =
			sql<number>`1.0 / (1.0 + greatest(0, extract(epoch FROM (${recallInstant(db, now)} - ${started})) / 86400.0))`.mapWith(
				Number,
			);
		// The score needs only the candidate's date. Rank first so the full
		// eligibility check stops after the 40 best eligible candidates.
		const rankedDates = db
			.select({
				factId: sql<string>`recall_dates.fact_id`.as("ranked_fact_id"),
				score: decay.as("ranked_score"),
			})
			.from(sql`(${candidates}) AS recall_dates`)
			.orderBy(desc(sql.identifier("ranked_score")), sql`recall_dates.fact_id`)
			.as("ranked_dates");
		return withinBudget(
			db,
			db
				.select({
					factId: sql<string>`${rankedDates.factId}`.as("temporal_fact_id"),
					score: sql<number>`${rankedDates.score}`
						.mapWith(Number)
						.as("temporal_score"),
				})
				.from(rankedDates)
				.crossJoin(sql`LATERAL (
					SELECT 1 FROM memory_facts WHERE ${memoryFacts.id} = ${rankedDates.factId}
					AND ${eligible(db, scope)} OFFSET 0
				) AS eligible_date`)
				.orderBy(desc(rankedDates.score), rankedDates.factId)
				.limit(40),
			budgetMs,
		);
	}
	const decay = sql<number>`1.0 / (1.0 + max(0, julianday(${now}) - julianday(${time})))`;
	// Separate time ranges let SQLite use each tenant/time index before
	// evaluating lifecycle predicates on just the matching fact IDs.
	const candidates = sql`${memoryFacts.id} IN (
		SELECT id FROM memory_facts WHERE organization_id = ${scope.organizationId}
		AND ${exactWindow(recallTime(db, sql`coalesce(valid_from, created_at)`))}
		UNION SELECT id FROM memory_facts WHERE organization_id = ${scope.organizationId}
		AND ${exactWindow(recallTime(db, sql`valid_to`))}
	)`;
	return withinBudget(
		db,
		db
			.select({
				factId: sql<string>`${memoryFacts.id}`.as("temporal_fact_id"),
				score: decay.as("temporal_score"),
			})
			.from(factLookup(db))
			.where(and(eligible(db, scope), candidates))
			.orderBy(desc(decay), memoryFacts.id)
			.limit(40),
		budgetMs,
	);
}

export async function hydrateRecall(
	db: DbQueryClient,
	scope: RecallScope,
	ids: string[],
	budgetMs?: number,
): Promise<Array<MemoryFact & { replacesFactIds: string[] }>> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	scope = { ...scope, ...normalizeTenantScope(scope) };
	if (!ids.length) return [];
	const select = db
		.select({
			...prefixedColumns(memoryFacts, "fact"),
			replacesFactIds: sql<string>`(
			SELECT coalesce(${coreStore(db) === "postgres" ? sql`json_agg(older.id)::text` : sql`json_group_array(older.id)`}, '[]') FROM memory_edges edge
			JOIN memory_facts older ON older.organization_id = ${scope.organizationId}
		AND older.id = CASE WHEN edge.source_fact_id = memory_facts.id THEN edge.target_fact_id ELSE edge.source_fact_id END
			WHERE (older.visibility IN ('org','shared') OR (older.visibility = 'private' AND older.tedi_id = ${scope.tediId ?? ""}))
			AND ((edge.relation_type = 'supersedes' AND edge.source_fact_id = memory_facts.id)
			OR (edge.relation_type = 'contradicts' AND (edge.source_fact_id = memory_facts.id OR edge.target_fact_id = memory_facts.id)
			AND (${recallTime(db, sql`coalesce(older.valid_from,older.created_at)`)}, older.id) < (${recallTime(db, sql`coalesce(memory_facts.valid_from,memory_facts.created_at)`)}, memory_facts.id)))
		)`
				.mapWith((value: string) => JSON.parse(value) as string[])
				.as("replaces_fact_ids"),
		})
		// D1 otherwise chooses archived_at and scans the whole active corpus
		// even for one ID. Keep ownership/lifecycle predicates on a PK lookup.
		.from(factLookup(db))
		.where(and(eligible(db, scope), anyIds(db, memoryFacts.id, ids)));
	const rows = await withinBudget(db, select, budgetMs);
	return filterEvidenceBackedLessons(db, scope, rows);
}
/**
 * Count at most one retrieval per fact every five minutes. Expertise uses this
 * approximate frequency; lifecycle readers retain freshness within five minutes.
 * The SQL fence also throttles concurrent searches across Worker isolates.
 */
export async function recordRecallAccess(
	db: DbQueryClient,
	tenantScope: TenantScope,
	ids: string[],
	recordAccess = true,
): Promise<void> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	if (!recordAccess || !ids.length) return;
	const now = new Date();
	const cutoff = new Date(now.getTime() - 5 * 60 * 1000).toISOString();
	await db
		.update(memoryFacts)
		.set({
			lastAccessedAt: now.toISOString(),
			accessCount: sql`${memoryFacts.accessCount} + 1`,
		})
		// `+organization_id` keeps the tenant fence without letting the planner
		// pick the org index: it otherwise walked every fact in the organization
		// (67k rows per recall on 7 Nov) instead of looking each id up by key.
		.where(
			and(
				anyIds(db, memoryFacts.id, [...new Set(ids)].slice(0, 100)),
				coreStore(db) === "postgres"
					? eq(memoryFacts.organizationId, orgId)
					: sql`${sqliteIndexHint(db, memoryFacts.organizationId)} = ${orgId}`,
				or(
					isNull(memoryFacts.lastAccessedAt),
					sql`${memoryFacts.lastAccessedAt} <= ${cutoff}`,
				),
			),
		);
}

/**
 * Drop recall-index rows whose fact ended or expired since it was indexed.
 * The recall view compares valid_to and expiresAt with the current time, so
 * passing time (not a write) is what makes these rows stale.
 */
export async function pruneExpiredFactRecall(
	db: DbQueryClient,
	tenantScope: TenantScope,
	limit = 500,
): Promise<number> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	// Postgres searches source rows directly and has no FTS5 projection.
	if (coreStore(db) === "postgres") return 0;
	// Stays raw: FTS5 shadow tables and changes() reads have no Drizzle builder.
	const [, pruned] = await db.batch([
		db.run(sql`DELETE FROM memory_fact_fts_recall WHERE rowid IN (
		SELECT rowid FROM memory_fact_fts_recall x WHERE x.organization_id = ${orgId}
		AND NOT EXISTS (SELECT 1 FROM memory_fact_recall_documents d WHERE d.rowid = x.rowid)
		ORDER BY rowid LIMIT ${Math.min(500, Math.max(1, limit))})`),
		db.get<{ changed: number }>(sql`SELECT changes() AS changed`),
	]);
	return pruned?.changed ?? 0;
}
