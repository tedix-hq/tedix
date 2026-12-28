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
import { sqliteIndexHint } from "../../utils/sqlite-index-hint";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

import type { DbQueryClient } from "../../query-client";
import { memoryEdges } from "../../schema/memory-edges";
import {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutions,
} from "../../schema/memory-entities";
import { memoryFacts, type MemoryFact } from "../../schema/memory-facts";
import { prefixedColumns } from "../../utils/select";
import type {
	RecallCandidate,
	RecallScope,
} from "../memory-graph/recall-types";
import { recallWindow } from "../memory-graph/recall-window";
import { filterEvidenceBackedLessons } from "./agent-lesson-evidence";
import { recallTerms } from "./lexical-recall-terms";
import {
	eligible,
	factLookup,
	recallInstant,
	recallTime,
} from "./recall-query";

/** Rows sampled from each day adjacent to a date window, for UTC offsets. */

/** Every run of consecutive terms, joined by single spaces. */

export async function graphRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
): Promise<RecallCandidate[]> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const terms = recallTerms(query);
	if (!terms.length) return [];
	// Resolve entities from the query, then traverse one fact edge from their
	// accepted mentions. Every hop independently fences organization ownership.
	const ent = memoryEntities;
	const r = memoryEntityResolutions;
	const m = memoryEntityMentions;
	const seedEligibility = eligible(db, {
		...scope,
		domainIds: undefined,
		factTypes: undefined,
		includeGraphAnchors: true,
		minConfidence: 0,
	});

	const seed = sqliteAlias(memoryFacts, "seed");
	const e = sqliteAlias(memoryEdges, "e");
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
	return (
		db
			.with(seeds)
			.select({
				factId: sql<string>`${memoryFacts.id}`.as("graph_fact_id"),
				score: sql<number>`${memoryFacts.confidence}`.as("graph_score"),
			})
			.from(factLookup())
			// bound-params: matched is a subquery, not a bound list.
			.where(and(eligible(db, scope), inArray(memoryFacts.id, matched)))
			.orderBy(desc(memoryFacts.confidence), memoryFacts.id)
			.limit(40)
	);
}

export async function temporalRecall(
	db: DbQueryClient,
	scope: RecallScope,
	query: string,
): Promise<RecallCandidate[]> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const window = recallWindow(query, new Date(scope.now ?? Date.now()));
	if (!window) return [];
	const time = sql`coalesce(${memoryFacts.validFrom}, ${memoryFacts.createdAt})`;
	const now = scope.now ?? new Date().toISOString();
	const exactWindow = (instant: SQL) =>
		sql`${instant} >= ${recallInstant(db, window.from)} AND ${instant} < ${recallInstant(db, window.to)}`;

	const decay = sql<number>`1.0 / (1.0 + max(0, julianday(${now}) - julianday(${time})))`;
	// Separate time ranges let SQLite use each tenant/time index before
	// evaluating lifecycle predicates on just the matching fact IDs.
	const candidates = sql`${memoryFacts.id} IN (
		SELECT id FROM memory_facts WHERE organization_id = ${scope.organizationId}
		AND ${exactWindow(recallTime(db, sql`coalesce(valid_from, created_at)`))}
		UNION SELECT id FROM memory_facts WHERE organization_id = ${scope.organizationId}
		AND ${exactWindow(recallTime(db, sql`valid_to`))}
	)`;
	return (
		db
			.select({
				factId: sql<string>`${memoryFacts.id}`.as("temporal_fact_id"),
				score: decay.as("temporal_score"),
			})
			.from(factLookup())
			.where(and(eligible(db, scope), candidates))
			// Places alternate between the organization's memories and the asking
			// tedi's own notes, so a busy tedi's notes never fill all of them.
			.orderBy(
				sql`row_number() OVER (PARTITION BY ${memoryFacts.visibility} = 'private' ORDER BY ${decay} DESC, ${memoryFacts.id})`,
				desc(decay),
				memoryFacts.id,
			)
			.limit(40)
	);
}

export async function hydrateRecall(
	db: DbQueryClient,
	scope: RecallScope,
	ids: string[],
): Promise<Array<MemoryFact & { replacesFactIds: string[] }>> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	if (!ids.length) return [];
	const select = db
		.select({
			...prefixedColumns(memoryFacts, "fact"),
			replacesFactIds: sql<string>`(
			SELECT coalesce(json_group_array(older.id), '[]') FROM memory_edges edge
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
		.from(factLookup())
		.where(
			and(
				eligible(db, scope),
				sql`${memoryFacts.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
			),
		);
	const rows = await select;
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
		// `+organization_id` keeps the tenant fence without letting the planner
		// pick the org index: it otherwise walked every fact in the organization
		// (67k rows per recall on 7 Nov) instead of looking each id up by key.
		.where(
			and(
				sql`${memoryFacts.id} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(ids)].slice(0, 100))}))`,
				sql`${sqliteIndexHint(memoryFacts.organizationId)} = ${orgId}`,
				or(
					isNull(memoryFacts.lastAccessedAt),
					sql`${memoryFacts.lastAccessedAt} <= ${cutoff}`,
				),
			),
		);
}
