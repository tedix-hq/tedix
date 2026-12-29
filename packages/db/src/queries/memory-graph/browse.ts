import { memoryFacts } from "../../schema-pg/tables/memory";

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { containsWords } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { notWaitingRule } from "./recall-query";

interface BrowseMemoryParams extends TenantScope {
	tediId?: string;
	view: "observations" | "stale" | "contradictions" | "gaps";
	factId?: string;
	search?: string;
	domainId?: string;
	minConfidence?: number;
	orderBy: "updated" | "confidence";
	limit: number;
	offset: number;
}

export async function browseMemory(
	db: DbQueryClient,
	input: BrowseMemoryParams,
) {
	input = { ...input, ...normalizeTenantScope(input) };
	const visible = input.tediId
		? sql`(${memoryFacts.visibility} IN ('org', 'shared') OR (${memoryFacts.visibility} = 'private' AND ${memoryFacts.tediId} = ${input.tediId}))`
		: sql`${memoryFacts.visibility} IN ('org', 'shared')`;
	const filters = [
		eq(memoryFacts.organizationId, input.organizationId),
		visible,
		// Unapproved rules are read on the Rules page only.
		notWaitingRule(),
	];
	if (input.factId) {
		filters.push(
			eq(memoryFacts.id, input.factId),
			isNull(memoryFacts.archivedAt),
			isNull(memoryFacts.validTo),
		);
	} else if (input.view === "stale") {
		// Keep the same age boundary as memory health, independent of review status.
		const cutoff = new Date(
			Date.now() - 60 * 24 * 60 * 60 * 1000,
		).toISOString();
		filters.push(
			isNull(memoryFacts.archivedAt),
			sql`COALESCE(${memoryFacts.lastAccessedAt}, ${memoryFacts.createdAt}) < ${cutoff}`,
		);
	} else if (input.view === "contradictions") {
		// Both ends must be visible; never expose a private target via its edge.
		filters.push(sql`EXISTS (
			SELECT 1 FROM memory_edges e JOIN memory_facts target ON target.id = e.target_fact_id
			WHERE e.source_fact_id = ${memoryFacts.id} AND e.relation_type = 'contradicts'
			AND target.organization_id = ${input.organizationId}
			AND (target.visibility IN ('org', 'shared') OR (target.visibility = 'private' AND target.tedi_id = ${input.tediId ?? ""}))
			AND ${notWaitingRule(sql`target.review_status`, sql`target.topic_key`)}
		)`);
	} else {
		filters.push(isNull(memoryFacts.archivedAt), isNull(memoryFacts.validTo));
		if (input.view === "gaps") filters.push(eq(memoryFacts.factType, "gap"));
		else
			filters.push(
				sql`${memoryFacts.factType} <> 'gap'`,
				sql`coalesce(CASE WHEN jsonb_typeof(${memoryFacts.metadata} #> '{consolidation,isHistory}') = 'boolean' THEN (${memoryFacts.metadata} #>> '{consolidation,isHistory}')::boolean END, false) = false`,
			);
	}
	if (input.search)
		filters.push(
			...containsWords(
				sql`lower(coalesce(${memoryFacts.summary}, '') || ' ' || ${memoryFacts.content})`,
				input.search,
			),
		);
	if (input.domainId) filters.push(eq(memoryFacts.domainId, input.domainId));
	if (input.minConfidence !== undefined)
		filters.push(sql`${memoryFacts.confidence} >= ${input.minConfidence}`);
	const limit = Math.min(25, Math.max(1, input.limit));
	const facts = await db
		.select()
		.from(memoryFacts)
		.where(and(...filters))
		.orderBy(
			...(input.orderBy === "confidence" ? [desc(memoryFacts.confidence)] : []),
			desc(memoryFacts.updatedAt),
			asc(memoryFacts.id),
		)
		.limit(limit + 1)
		.offset(input.offset);
	return {
		facts: facts.slice(0, limit),
		nextOffset: facts.length > limit ? input.offset + limit : null,
	};
}
