import { jsonRead, booleanValue, coreStore } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-graph";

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

const LEGACY_PROOF_KEY_PREFIX = "fictional:orchard-memory-proof-20261018:";

export async function browseMemory(
	db: DbQueryClient,
	input: BrowseMemoryParams,
) {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const position = coreStore(db) === "postgres" ? sql`strpos` : sql`instr`;
	input = { ...input, ...normalizeTenantScope(input) };
	const visible = input.tediId
		? sql`(${memoryFacts.visibility} IN ('org', 'shared') OR ${memoryFacts.tediId} = ${input.tediId})`
		: sql`${memoryFacts.visibility} IN ('org', 'shared')`;
	// Appending the separator also matches unsuffixed keys from the live smoke test.
	const filters = [
		eq(memoryFacts.organizationId, input.organizationId),
		visible,
		sql`${position}(coalesce(${memoryFacts.topicKey}, '') || ':', ${LEGACY_PROOF_KEY_PREFIX}) <> 1`,
		sql`${position}(coalesce(${jsonRead(db, memoryFacts.metadata, ["consolidation", "entityKey"])}, '') || ':', ${LEGACY_PROOF_KEY_PREFIX}) <> 1`,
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
			AND (target.visibility IN ('org', 'shared') OR target.tedi_id = ${input.tediId ?? ""})
		)`);
	} else {
		filters.push(isNull(memoryFacts.archivedAt), isNull(memoryFacts.validTo));
		if (input.view === "gaps") filters.push(eq(memoryFacts.factType, "gap"));
		else
			filters.push(
				sql`${memoryFacts.factType} <> 'gap'`,
				sql`coalesce(${jsonRead(db, memoryFacts.metadata, ["consolidation", "isHistory"], "boolean")}, ${booleanValue(db, false)}) = ${booleanValue(db, false)}`,
			);
	}
	if (input.search?.trim())
		filters.push(
			or(
				sql`${position}(lower(${memoryFacts.content}), lower(${input.search.trim()})) > 0`,
				sql`${position}(lower(coalesce(${memoryFacts.summary}, '')), lower(${input.search.trim()})) > 0`,
			)!,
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
