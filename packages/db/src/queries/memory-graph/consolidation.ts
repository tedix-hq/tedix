import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonRead,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { prefixedColumns } from "../../utils/select";
import { filterConsolidatedEvidence } from "./consolidation-evidence";
import { readConsolidation } from "./consolidation-format";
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
const MAX_TARGETS = 10;

async function refreshTarget(
	db: DbQueryClient,
	tenantScope: TenantScope,
	target: ConsolidationTarget,
	changedSourceIds: string[] = [],
) {
	const { memoryFacts, factsById, entityKey, clusterTopic } =
		observationSql(db);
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
				sql`${clusterTopic} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${target.topicKey}`,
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
			SELECT edge.target_fact_id FROM memory_edges edge WHERE edge.relation_type = 'contradicts' AND ${anyIds(db, sql`edge.source_fact_id`, clusterIds)}
			UNION SELECT edge.source_fact_id FROM memory_edges edge WHERE edge.relation_type = 'contradicts' AND ${anyIds(db, sql`edge.target_fact_id`, clusterIds)})`,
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
					sql`edge.relation_type = 'contradicts' AND ${anyIds(db, sql`edge.source_fact_id`, ids)} AND ${anyIds(db, sql`edge.target_fact_id`, ids)}`,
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
	const { memoryFacts, factsById, derivedFacts } = observationSql(db);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const observations = await db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(derivedFacts)
		.where(
			and(
				targetScope(db, orgId, target),
				eq(memoryFacts.source, "consolidation://observation"),
				sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "kind"])} = 'observation'`,
				sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "isHistory"], "boolean")} = ${booleanValue(db, false)}`,
				sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "entityKey"])} = ${target.entityKey}`,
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
					and(rawSources(db, orgId), anyIds(db, memoryFacts.id, sourceIds)),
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

/** Rotate existing heads by last evidence check and admit new topics in bounded groups. */
export async function consolidateMemory(
	db: DbQueryClient,
	tenantScope: TenantScope,
	options: { tediId?: string; topicKey?: string; limit?: number } = {},
) {
	const { memoryFacts, derivedFacts, entityKey, clusterTopic } =
		observationSql(db);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const limit = Math.min(
		MAX_TARGETS,
		Math.max(1, options.limit ?? MAX_TARGETS),
	);
	const heads = await db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(derivedFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.source, "consolidation://observation"),
				options.tediId ? eq(memoryFacts.tediId, options.tediId) : undefined,
				sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "kind"])} = 'observation'`,
				sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "isHistory"], "boolean")} = ${booleanValue(db, false)}`,
				options.topicKey
					? sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "topicKey"])} = ${options.topicKey}`
					: undefined,
			),
		)
		.orderBy(asc(memoryFacts.lastVerifiedAt), asc(memoryFacts.id))
		.limit(limit);
	const recent = await db
		.select({
			entityKey,
			topicKey: clusterTopic,
			tediId: memoryFacts.tediId,
			visibility: memoryFacts.visibility,
			memoryScope: memoryFacts.memoryScope,
		})
		.from(memoryFacts)
		.where(
			and(
				sourceTopic(db, options.topicKey),
				rawSources(db, orgId),
				options.tediId ? eq(memoryFacts.tediId, options.tediId) : undefined,
				options.topicKey
					? sql`${clusterTopic} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${options.topicKey}`
					: undefined,
				sql`${entityKey} IS NOT NULL`,
				sql`NOT EXISTS (SELECT 1 FROM memory_facts head WHERE head.organization_id = ${orgId}
				AND head.source = 'consolidation://observation' AND head.valid_to IS NULL AND head.archived_at IS NULL
				AND ${jsonRead(db, sql`head.metadata`, ["consolidation", "entityKey"])} = ${entityKey}
				AND ${jsonRead(db, sql`head.metadata`, ["consolidation", "topicKey"])} ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} ${clusterTopic}
				AND head.tedi_id ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} memory_facts.tedi_id AND head.visibility ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} memory_facts.visibility AND head.memory_scope ${coreStore(db) === "postgres" ? sql`IS NOT DISTINCT FROM` : sql`IS`} memory_facts.memory_scope)`,
			),
		)
		.groupBy(
			...(coreStore(db) === "postgres"
				? [sql`1`, sql`2`, sql`3`, sql`4`, sql`5`]
				: [
						entityKey,
						clusterTopic,
						memoryFacts.tediId,
						memoryFacts.visibility,
						memoryFacts.memoryScope,
					]),
		)
		.having(sql`count(*) >= 2`)
		.orderBy(desc(sql`max(${memoryFacts.updatedAt})`))
		.limit(limit);
	const targets = new Map<string, ConsolidationTarget>();
	for (const head of heads) {
		const meta = readConsolidation(head);
		if (meta) {
			const target = {
				...head,
				entityKey: meta.entityKey,
				topicKey: meta.topicKey,
			};
			targets.set(
				JSON.stringify([
					target.entityKey,
					target.topicKey,
					target.tediId,
					target.visibility,
					target.memoryScope,
				]),
				target,
			);
		}
	}
	for (const target of recent)
		targets.set(
			JSON.stringify([
				target.entityKey,
				target.topicKey,
				target.tediId,
				target.visibility,
				target.memoryScope,
			]),
			target,
		);
	let observations = 0,
		overflow = 0;
	for (const target of [...targets.values()].slice(0, MAX_TARGETS * 2)) {
		const result = await refreshTarget(db, tenantScope, target);
		observations += result.written;
		overflow += Number(result.overflow);
	}
	return { observations, overflow };
}

/** Mutation path: every direct dependent is refreshed, in bounded pages, without a model call. */
export async function refreshConsolidatedForFact(
	db: DbQueryClient,
	tenantScope: TenantScope,
	factId: string,
) {
	const { memoryFacts, factsById } = observationSql(db);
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
					sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "kind"])} = 'observation'`,
					sql`${jsonRead(db, memoryFacts.metadata, ["consolidation", "isHistory"], "boolean")} = ${booleanValue(db, false)}`,
					anyIds(db, memoryFacts.id, dependentIds),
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
