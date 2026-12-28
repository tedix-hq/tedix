import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { oneLine } from "@tedix/worker-kit/text";

import type { DbQueryClient } from "../../query-client";
import type { MemoryFact } from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { prefixedColumns } from "../../utils/select";
import {
	consolidationDigest,
	consolidationStatement,
	readConsolidation,
} from "./consolidation-format";
import { observationSql, rawSources } from "./consolidation-sources";
import { findCitationDependents } from "./fact-citations";
import { notWaitingRule } from "./recall-query";

/** Shared recall boundary: held evidence is never injected, even before the next reflection. */
export async function filterConsolidatedEvidence<
	T extends { id: string; metadata: MemoryFact["metadata"] },
>(
	db: DbQueryClient,
	tenantScope: TenantScope,
	rows: T[],
	prefer = true,
): Promise<T[]> {
	const { memoryFacts, factsById } = observationSql();
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const derived = rows.filter(
		(row) => row.metadata?.consolidation !== undefined,
	);
	if (!derived.length) return rows;
	const sourceIds = [
		...new Set(
			derived.flatMap(
				(row) =>
					readConsolidation(row)?.evidence.sources.map((s) => s.id) ?? [],
			),
		),
	];
	const sources = await db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(factsById)
		.where(
			and(
				rawSources(db, orgId),
				sql`${memoryFacts.id} = ANY(${sql.param(sourceIds)}::text[])`,
			),
		);
	const live = new Map(sources.map((source) => [source.id, source]));
	const hashes = new Map(
		await Promise.all(
			sources.map(
				async (source) =>
					[source.id, await consolidationDigest(source.content)] as const,
			),
		),
	);
	const observationIds = [
		...new Set(
			derived.flatMap((row) => readConsolidation(row)?.observationIds ?? []),
		),
	];
	const liveObservations = new Set<string>();
	{
		const heads = await db
			.select(prefixedColumns(memoryFacts, "fact"))
			.from(factsById)
			.where(
				and(
					eq(memoryFacts.organizationId, orgId),
					sql`${memoryFacts.id} = ANY(${sql.param(observationIds)}::text[])`,
					isNull(memoryFacts.validTo),
					isNull(memoryFacts.archivedAt),
					sql`${memoryFacts.metadata} #>> '{consolidation,state}' = 'live'`,
					sql`CASE WHEN jsonb_typeof(${memoryFacts.metadata} #> '{consolidation,isHistory}') = 'boolean' THEN (${memoryFacts.metadata} #>> '{consolidation,isHistory}')::boolean END = false`,
				),
			);
		for (const head of heads) liveObservations.add(head.id);
	}
	// A newly written conflict must hold cached claims even before its refresh finishes.
	const conflicted = new Set<string>();
	{
		const ids = sourceIds;
		const conflicts = await db
			.select({ id: sql<string>`f.id` })
			.from(sql`memory_facts f`)
			.where(sql`f.organization_id = ${orgId} AND f.id = ANY(${sql.param(ids)}::text[]) AND EXISTS (
			SELECT 1 FROM memory_edges edge JOIN memory_facts other ON other.id = CASE WHEN edge.source_fact_id = f.id THEN edge.target_fact_id ELSE edge.source_fact_id END
			WHERE edge.relation_type = 'contradicts' AND (edge.source_fact_id = f.id OR edge.target_fact_id = f.id)
			AND other.organization_id = ${orgId} AND other.valid_to IS NULL AND other.archived_at IS NULL
			AND ${notWaitingRule(sql`other.review_status`, sql`other.topic_key`)})`);
		for (const conflict of conflicts) conflicted.add(conflict.id);
	}
	const eligible = rows.filter((row) => {
		if (row.metadata?.consolidation === undefined) return true;
		const meta = readConsolidation(row);
		return (
			!!meta &&
			!("validTo" in row && row.validTo) &&
			!("archivedAt" in row && row.archivedAt) &&
			!meta.isHistory &&
			meta.state === "live" &&
			"content" in row &&
			row.content ===
				consolidationStatement(
					meta.evidence.sources.flatMap(
						(citation) => live.get(citation.id) ?? [],
					),
					false,
				) &&
			(meta.kind === "observation"
				? meta.observationIds.length === 0
				: meta.observationIds.length > 0) &&
			meta.evidence.state === "live" &&
			meta.evidence.sources.length > 0 &&
			meta.evidence.supportCount ===
				new Set(meta.evidence.sources.map((s) => s.id)).size &&
			meta.observationIds.every((id) => liveObservations.has(id)) &&
			meta.evidence.sources.every((citation) => {
				const source = live.get(citation.id);
				return (
					source &&
					source.reviewStatus !== "disputed" &&
					!conflicted.has(source.id) &&
					source.tediId === meta.scope.tediId &&
					source.visibility === meta.scope.visibility &&
					source.memoryScope === meta.scope.memoryScope &&
					hashes.get(source.id) === meta.sourceHashes[source.id] &&
					oneLine(source.content).includes(citation.quote)
				);
			})
		);
	});
	if (!prefer) return eligible;
	const covered = new Set(
		eligible.flatMap((row) => {
			const meta = readConsolidation(row);
			return meta
				? [...meta.evidence.sources.map((s) => s.id), ...meta.observationIds]
				: [];
		}),
	);
	return eligible.filter((row) => !covered.has(row.id));
}

/** Bring a cached summary into the static Home recall set even when only its raw sources ranked. */
export async function preferConsolidatedFacts(
	db: DbQueryClient,
	tenantScope: TenantScope,
	facts: MemoryFact[],
	tediId?: string,
) {
	const { memoryFacts, factsById } = observationSql();
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	if (!facts.length) return facts;
	const ids = await findCitationDependents(
		db,
		tenantScope,
		facts.map((fact) => fact.id),
	);
	const candidates = await db
		.select(prefixedColumns(memoryFacts, "fact"))
		.from(factsById)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				sql`${memoryFacts.id} = ANY(${sql.param(ids)}::text[])`,
				inArray(memoryFacts.source, [
					"consolidation://observation",
					"consolidation://standing_summary",
				]),
				isNull(memoryFacts.validTo),
				isNull(memoryFacts.archivedAt),
				sql`(${memoryFacts.visibility} IN ('org', 'shared') OR (${memoryFacts.visibility} = 'private' AND ${memoryFacts.tediId} = ${tediId ?? ""}))`,
			),
		)
		.orderBy(desc(memoryFacts.updatedAt), asc(memoryFacts.id))
		.limit(50);
	const merged = new Map(
		[...candidates.filter((fact) => readConsolidation(fact)), ...facts].map(
			(fact) => [fact.id, fact],
		),
	);
	return filterConsolidatedEvidence(db, tenantScope, [...merged.values()]);
}
