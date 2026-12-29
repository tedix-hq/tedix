import { memoryDomains, memoryFacts } from "../../schema-pg/tables/memory";

import { prefixedColumns } from "../../utils/select";
/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { preferConsolidatedFacts } from "./consolidation-evidence";

import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { readableFactVisibility } from "./fact-search";
import { type MemoryFact } from "../../schema/memory-facts";
import { notWaitingRule, recallInstant, recallTime } from "./recall-query";

export async function getTopPlatformFacts(
	db: DbClient,
	tenantScope: TenantScope,
	options?: { tediId?: string; limit?: number },
): Promise<Array<{ fact: MemoryFact; domainName: string | null }>> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const limit = options?.limit ?? 30;
	const now = new Date().toISOString();

	// One query PER priority instead of `OR`-ing the two and re-ranking with
	// `CASE WHEN priority = 'core' THEN 0 ELSE 1 END`. That CASE was the whole
	// cost: it is not an indexable ordering, so SQLite materialised every
	// core/active fact in the organization into a temp B-tree just to take 30 of
	// them -- 79,204 rows and 4,960ms on production, on EVERY Home turn, because
	// context assembly calls this per turn. Adding an index alone does not fix it
	// (verified against the planner: the temp B-tree survives while the CASE is
	// there); the ordering has to become index-shaped first.
	//
	// Splitting is exactly equivalent. The old ORDER BY emitted every `core` row
	// ahead of every `active` row, each group already sorted by confidence then
	// last-accessed, so concatenating the two groups and truncating reproduces
	// the same sequence. Each half is now a plain equality lookup that
	// `idx_memory_facts_priority_rank` serves in order, so the query stops at the LIMIT.
	const selectByPriority = (priority: "core" | "active") => {
		const conditions = [
			eq(memoryFacts.organizationId, orgId),
			eq(memoryFacts.priority, priority),
			// A private fact is its own tedi's; it never takes a place in the limit.
			readableFactVisibility(options?.tediId),
			isNull(memoryFacts.archivedAt),
			// Before the limit, so waiting rules and replaced or expired facts
			// cannot push out facts in use.
			notWaitingRule(),
			or(
				isNull(memoryFacts.validTo),
				sql`${recallTime(db, sql`${memoryFacts.validTo}`)} > ${recallInstant(db, now)}`,
			)!,
		];
		if (options?.tediId) {
			// Include both tedi-specific and org-wide (null tediId) facts
			conditions.push(
				or(eq(memoryFacts.tediId, options.tediId), isNull(memoryFacts.tediId))!,
			);
		}
		return db
			.select({
				fact: prefixedColumns(memoryFacts, "fact"),
				domainName: memoryDomains.name,
			})
			.from(memoryFacts)
			.leftJoin(
				memoryDomains,
				and(
					eq(memoryFacts.domainId, memoryDomains.id),
					eq(memoryFacts.organizationId, memoryDomains.organizationId),
				),
			)
			.where(and(...conditions))
			.orderBy(desc(memoryFacts.confidence), desc(memoryFacts.lastAccessedAt))
			.limit(limit);
	};

	// Batched so the split still costs one round trip, not two.
	const [core, active] = await db.batch([
		selectByPriority("core"),
		selectByPriority("active"),
	]);

	const rows = [...core, ...active].slice(0, limit);
	const facts = await preferConsolidatedFacts(
		db,
		tenantScope,
		rows.map((row) => row.fact),
		options?.tediId,
	);
	const domains = new Map(
		rows.map((row) => [row.fact.domainId, row.domainName]),
	);
	return facts.slice(0, limit).map((fact) => ({
		fact,
		domainName: (fact.domainId ? domains.get(fact.domainId) : null) ?? null,
	}));
}
