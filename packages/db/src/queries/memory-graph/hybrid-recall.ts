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
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, sqliteIndexHint } from "../../core-store/dialect";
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
import { recallTerms } from "./lexical-recall-terms";
import {
	eligible,
	eligibleColumns,
	factLookup,
	POSTGRES_RECALL_CANDIDATES,
	POSTGRES_RECALL_POOL,
	recallInstant,
	recallTime,
	withinBudget,
} from "./recall-query";
import type { RecallCandidate, RecallScope } from "./recall-types";
import { DAY_MS, recallWindow } from "./recall-window";

/** Rows sampled from each day adjacent to a date window, for UTC offsets. */
const POSTGRES_RECALL_EDGE_POOL = 32;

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
