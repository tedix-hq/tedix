import { and, asc, eq, sql } from "drizzle-orm";

import type { DbQueryClient } from "../../query-client";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";
import { prefixedColumns } from "../../utils/select";
import { readConsolidation } from "../memory-graph/consolidation-format";
import { filterConsolidatedEvidence } from "./consolidation-evidence";
import {
	consolidationHeadId,
	persistConsolidationHead,
	readConsolidationHead,
} from "./consolidation-heads";
import {
	observationSql,
	rawSources,
	sourceTopic,
	targetScope,
	type ConsolidationTarget,
} from "./consolidation-sources";
import { findCitationDependents } from "./fact-citations";

const MAX_SOURCES = 50;

async function refreshTarget(
	db: DbQueryClient,
	tenantScope: TenantScope,
	target: ConsolidationTarget,
	changedSourceIds: string[] = [],
) {
	const { memoryFacts, factsById, entityKey, clusterTopic } = observationSql();
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	let sources = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				targetScope(db, orgId, target),
				sourceTopic(db, target.topicKey),
				rawSources(db, orgId),
				sql`${entityKey} = ${target.entityKey}`,
				sql`${clusterTopic} IS ${target.topicKey}`,
			),
		)
		.orderBy(asc(memoryFacts.id))
		.limit(MAX_SOURCES + 1);
	const clusterIds = sources.map((source) => source.id);
	if (clusterIds.length && clusterIds.length <= MAX_SOURCES) {
		// Explicit conflicts are evidence for this observation even when the
		// new source has a different state/topic key. Keep the same read scope.
		const opposing = await db
			.select(prefixedColumns(memoryFacts, "fact"))
			.from(factsById)
			.where(
				and(
					rawSources(db, orgId),
					targetScope(db, orgId, target),
					sql`${memoryFacts.id} IN (
			SELECT edge.target_fact_id FROM memory_edges edge WHERE edge.relation_type = 'contradicts' AND edge.source_fact_id IN (SELECT value FROM json_each(${JSON.stringify(clusterIds)}))
			UNION SELECT edge.source_fact_id FROM memory_edges edge WHERE edge.relation_type = 'contradicts' AND edge.target_fact_id IN (SELECT value FROM json_each(${JSON.stringify(clusterIds)})))`,
				),
			)
			.orderBy(asc(memoryFacts.id))
			.limit(MAX_SOURCES + 1);
		sources = [
			...new Map(
				[...sources, ...opposing].map((source) => [source.id, source]),
			).values(),
		].sort((a, b) => a.id.localeCompare(b.id));
	}
	// Never turn a bounded sample into a complete summary of a larger cluster.
	if (sources.length > MAX_SOURCES) return { written: 0, overflow: true };
	if (
		sources.length < 2 &&
		!(await readConsolidationHead(
			db,
			tenantScope,
			await consolidationHeadId(orgId, target, "observation"),
		))
	)
		return { written: 0, overflow: false };
	const ids = sources.map((fact) => fact.id);
	const conflicts = ids.length
		? await db
				.select({ id: sql<string>`edge.id` })
				.from(sql`memory_edges edge`)
				.where(
					sql`edge.relation_type = 'contradicts' AND edge.source_fact_id IN (SELECT value FROM json_each(${JSON.stringify(ids)})) AND edge.target_fact_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
				)
				.limit(1)
		: [];
	const observation = await persistConsolidationHead(
		db,
		tenantScope,
		target,
		"observation",
		sources,
		{
			disputed:
				conflicts.length > 0 ||
				sources.some((s) => s.reviewStatus === "disputed"),
			changedSourceIds,
		},
	);
	if (!observation) return { written: 0, overflow: false };
	await refreshSummary(db, tenantScope, target, changedSourceIds);
	await db
		.update(memoryFacts)
		.set({ lastVerifiedAt: new Date().toISOString() })
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.id, observation.id),
			),
		);
	return { written: 1, overflow: false };
}
async function refreshSummary(
	db: DbQueryClient,
	tenantScope: TenantScope,
	target: ConsolidationTarget,
	changedSourceIds: string[],
) {
	const { memoryFacts, factsById, derivedFacts } = observationSql();
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const observations = await db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(derivedFacts)
		.where(
			and(
				targetScope(db, orgId, target),
				eq(memoryFacts.source, "consolidation://observation"),
				sql`json_extract(${memoryFacts.metadata}, '$.consolidation.kind') = 'observation'`,
				sql`json_extract(${memoryFacts.metadata}, '$.consolidation.isHistory') = 0`,
				sql`json_extract(${memoryFacts.metadata}, '$.consolidation.entityKey') = ${target.entityKey}`,
			),
		)
		.orderBy(asc(memoryFacts.id))
		.limit(MAX_SOURCES + 1);
	if (observations.length > MAX_SOURCES) return;
	const live = await filterConsolidatedEvidence(
		db,
		tenantScope,
		observations,
		false,
	);
	// Summary citations remain raw facts, so a source retraction invalidates both levels.
	const sourceIds = [
		...new Set(
			live.flatMap(
				(observation) =>
					readConsolidation(observation)?.evidence.sources.map(
						(source) => source.id,
					) ?? [],
			),
		),
	];
	if (sourceIds.length > MAX_SOURCES) return;
	const sources = sourceIds.length
		? await db
				.select(prefixedColumns(memoryFacts, "fact"))
				.from(factsById)
				.where(
					and(
						rawSources(db, orgId),
						sql`${memoryFacts.id} IN (SELECT value FROM json_each(${JSON.stringify(sourceIds)}))`,
					),
				)
				.orderBy(asc(memoryFacts.id))
		: [];
	await persistConsolidationHead(
		db,
		tenantScope,
		{ ...target, topicKey: null },
		"standing_summary",
		sources,
		{
			observationIds: live.map((observation) => observation.id),
			changedSourceIds,
		},
	);
}

/** Mutation path: every direct dependent is refreshed, in bounded pages, without a model call. */
export async function refreshConsolidatedForFact(
	db: DbQueryClient,
	tenantScope: TenantScope,
	factId: string,
) {
	const { memoryFacts, factsById } = observationSql();
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const { id, metadata, tediId, visibility, memoryScope } = prefixedColumns(
		memoryFacts,
		"fact",
	);
	const dependentIds = await findCitationDependents(db, tenantScope, [factId]);
	let cursor = "";
	while (true) {
		const rows = await db
			.select({ id, metadata, tediId, visibility, memoryScope })
			.from(factsById)
			.where(
				and(
					eq(memoryFacts.organizationId, orgId),
					eq(memoryFacts.source, "consolidation://observation"),
					sql`${memoryFacts.id} > ${cursor}`,
					sql`json_extract(${memoryFacts.metadata}, '$.consolidation.kind') = 'observation'`,
					sql`json_extract(${memoryFacts.metadata}, '$.consolidation.isHistory') = 0`,
					sql`${memoryFacts.id} IN (SELECT value FROM json_each(${JSON.stringify(dependentIds)}))`,
				),
			)
			.orderBy(asc(memoryFacts.id))
			.limit(10);
		for (const row of rows) {
			const meta = readConsolidation(row);
			if (meta)
				await refreshTarget(
					db,
					tenantScope,
					{ ...row, entityKey: meta.entityKey, topicKey: meta.topicKey },
					[factId],
				);
		}
		if (rows.length < 10) break;
		cursor = rows.at(-1)!.id;
	}
}
