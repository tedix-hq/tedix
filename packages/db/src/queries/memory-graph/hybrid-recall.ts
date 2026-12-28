import { and, desc, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { memoryEntities, memoryFacts } from "../../schema-pg/tables/memory";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

import type { DbQueryClient } from "../../query-client";

import { type MemoryFact } from "../../schema/memory-facts";
import { prefixedColumns } from "../../utils/select";
import { filterEvidenceBackedLessons } from "./agent-lesson-evidence";
import { recallTerms } from "./lexical-recall-terms";
import {
	eligible,
	eligibleColumns,
	factLookup,
	liveColumns,
	notWaitingRule,
	POSTGRES_RECALL_CANDIDATES,
	POSTGRES_RECALL_POOL,
	recallAudience,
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
	scope = {
		...scope,
		...normalizeTenantScope(scope),
		now: scope.now ?? new Date().toISOString(),
	};
	const terms = recallTerms(query);
	if (!terms.length) return [];
	// Resolve entities from the query, then traverse one fact edge from their
	// accepted mentions. Every hop independently fences organization ownership.
	const ent = memoryEntities;
	const seedEligibility = eligible(db, {
		...scope,
		domainIds: undefined,
		factTypes: undefined,
		includeGraphAnchors: true,
		minConfidence: 0,
	});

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
					AND ${ent.normalizedName} = ANY(${sql.param(termRuns(terms))}::text[])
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
	const resultEligibility = eligible(db, scope);
	// Follow the source/target index per seed, checking each opposite endpoint
	// by primary key before it takes one of the available neighbor places.
	const neighbors = (from: SQL, to: SQL) => sql`(
			SELECT neighbor.fact_id, neighbor.confidence FROM ${seeds}
			CROSS JOIN LATERAL (
				SELECT ${to} AS fact_id, neighbor_fact.confidence
				FROM memory_edges edge
				CROSS JOIN LATERAL (
					SELECT confidence FROM memory_facts
					WHERE ${memoryFacts.id} = ${to} AND ${resultEligibility}
					OFFSET 0
				) AS neighbor_fact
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
				score: sql<number>`matched.confidence`
					.mapWith(Number)
					.as("graph_score"),
			})
			.from(sql`(
					SELECT ${seeds.factId}, seed_fact.confidence FROM ${seeds}
					CROSS JOIN LATERAL (
						SELECT confidence FROM memory_facts
						WHERE ${memoryFacts.id} = ${seeds.factId} AND ${resultEligibility}
						OFFSET 0
					) AS seed_fact
					UNION ${neighbors(sql`edge.source_fact_id`, sql`edge.target_fact_id`)}
					UNION ${neighbors(sql`edge.target_fact_id`, sql`edge.source_fact_id`)}
				) AS matched`)
			.orderBy(desc(sql`matched.confidence`), sql`matched.fact_id`)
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
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const window = recallWindow(query, new Date(scope.now ?? Date.now()));
	if (!window) return [];
	const time = sql`coalesce(${memoryFacts.validFrom}, ${memoryFacts.createdAt})`;
	const now = scope.now ?? new Date().toISOString();
	const exactWindow = (instant: SQL) =>
		sql`${instant} >= ${recallInstant(db, window.from)} AND ${instant} < ${recallInstant(db, window.to)}`;

	// Cap the date index rows read (POSTGRES_RECALL_POOL), not just the
	// rows kept. Seek the requested UTC dates first, then sample each
	// adjacent day separately for offsets crossing midnight. A busy
	// adjacent day must not hide candidates inside the requested dates.
	// Each seek names one audience, so facts the asker may not see never
	// take those places: in a busy organization they were all of them.
	const audiences = [sql`''`, ...(scope.tediId ? [sql`${scope.tediId}`] : [])];
	const dayText = (value: string, days: number) =>
		new Date(Date.parse(value) + days * DAY_MS).toISOString().slice(0, 10);
	const fromDay = dayText(window.from, 0);
	const toDay = dayText(window.to, 0);
	const dates = (boundary: SQL) => {
		const indexedTime = sql`(${boundary}) COLLATE "C"`;
		const seek = (
			audience: SQL,
			from: string,
			to: string,
			pool: number,
			ascending = false,
		) =>
			sql`(${db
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
						sql`${recallAudience()} = ${audience}`,
						liveColumns(),
						notWaitingRule(),
						sql`${indexedTime} >= ${from} AND ${indexedTime} < ${to}`,
					),
				)
				.orderBy(ascending ? indexedTime : desc(indexedTime))
				.limit(pool)})`;
		// Each audience keeps its own newest candidates, so a tedi's many
		// newer notes never push the organization's memories out of the cap.
		const newest = audiences.map((audience, place) => {
			const seeks = [
				seek(audience, fromDay, toDay, POSTGRES_RECALL_POOL),
				seek(
					audience,
					dayText(window.from, -1),
					fromDay,
					POSTGRES_RECALL_EDGE_POOL,
				),
				seek(
					audience,
					toDay,
					dayText(window.to, 1),
					POSTGRES_RECALL_EDGE_POOL,
					true,
				),
			];
			return sql`(${db
				.select({
					factId: sql<string>`date_pool.fact_id`.as("fact_id"),
					startTime: sql<string>`date_pool.start_time`.as("start_time"),
					audience: sql<number>`${sql.raw(String(place))}`.as("audience"),
				})
				.from(sql`(${sql.join(seeks, sql` UNION ALL `)}) AS date_pool`)
				.where(
					and(
						sql`date_pool.eligible`,
						exactWindow(recallTime(db, sql`date_pool.boundary`)),
					),
				)
				.orderBy(desc(sql`date_pool.start_time COLLATE "C"`))
				.limit(POSTGRES_RECALL_CANDIDATES)})`;
		});
		return sql.join(newest, sql` UNION ALL `);
	};
	const starts = dates(time);
	const candidates =
		Date.parse(window.to) > Date.parse(now)
			? sql`(${starts}) UNION (${dates(sql`${memoryFacts.validTo}`)})`
			: starts;
	const started = recallTime(db, sql`recall_dates.start_time`);
	const decay =
		sql<number>`1.0 / (1.0 + greatest(0, extract(epoch FROM (${recallInstant(db, now)} - ${started})) / 86400.0))`.mapWith(
			Number,
		);
	// The score needs only the candidate's date. Rank first so the full
	// eligibility check stops after the 40 best eligible candidates.
	// Places alternate between the organization's memories and the asking
	// tedi's own notes, newest first in each, so neither crowds out the
	// other; when one runs out the other takes the remaining places.
	const rankedDates = db
		.select({
			factId: sql<string>`recall_dates.fact_id`.as("ranked_fact_id"),
			score: decay.as("ranked_score"),
			place:
				sql<number>`row_number() OVER (PARTITION BY recall_dates.audience ORDER BY ${decay} DESC, recall_dates.fact_id)`.as(
					"ranked_place",
				),
		})
		.from(sql`(${candidates}) AS recall_dates`)
		.orderBy(
			sql`ranked_place`,
			desc(sql.identifier("ranked_score")),
			sql`recall_dates.fact_id`,
		)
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
			.orderBy(
				sql`${rankedDates.place}`,
				desc(rankedDates.score),
				rankedDates.factId,
			)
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
	scope = { ...scope, ...normalizeTenantScope(scope) };
	if (!ids.length) return [];
	const select = db
		.select({
			...prefixedColumns(memoryFacts, "fact"),
			replacesFactIds: sql<string>`(
			SELECT coalesce(json_agg(older.id)::text, '[]') FROM memory_edges edge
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
		.from(factLookup())
		.where(
			and(
				eligible(db, scope),
				sql`${memoryFacts.id} = ANY(${sql.param(ids)}::text[])`,
			),
		);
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
		.where(
			and(
				sql`${memoryFacts.id} = ANY(${sql.param([...new Set(ids)].slice(0, 100))}::text[])`,
				eq(memoryFacts.organizationId, orgId),
				or(
					isNull(memoryFacts.lastAccessedAt),
					sql`${memoryFacts.lastAccessedAt} <= ${cutoff}`,
				),
			),
		);
}
