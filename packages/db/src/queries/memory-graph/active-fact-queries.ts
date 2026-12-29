import { and, asc, count, eq, isNull, not, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { memoryFacts } from "../../schema-pg/tables/memory";

import { type MemoryFact } from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { notLearnedInChat, notWaitingRule } from "./recall-query";

/** Largest page any caller reads; keeps every search a bounded index walk. */
const FACT_SEARCH_MAX_LIMIT = 500;

export function boundedLimit(limit: number | undefined): number {
	return Math.max(1, Math.min(FACT_SEARCH_MAX_LIMIT, limit ?? 50));
}

export interface BoundedFactCount {
	count: number;
	/** True when more facts match than `cap`. */
	capped: boolean;
}

export interface CurrentFactFilters {
	tediId?: string;
	domainId?: string;
	includeGraphAnchors?: boolean;
}

export function currentFactConditions(filters: CurrentFactFilters) {
	const conditions = [isNull(memoryFacts.validTo)];
	if (filters.tediId) conditions.push(eq(memoryFacts.tediId, filters.tediId));
	if (filters.domainId)
		conditions.push(eq(memoryFacts.domainId, filters.domainId));
	if (!filters.includeGraphAnchors) {
		conditions.push(
			not(eq(memoryFacts.memoryScope, "graph"))!,
			not(eq(memoryFacts.usePolicy, "do_not_inject_automatically"))!,
			notWaitingRule(),
		);
	}
	return conditions;
}

/**
 * Count at most `cap + 1` matching non-archived facts. Search totals include
 * all non-archived facts; callers passing `currentFacts` use the same filters
 * as getActiveFacts.
 */
export async function countActiveFactsUpTo(
	db: DbClient,
	tenantScope: TenantScope,
	cap: number,
	currentFacts?: CurrentFactFilters,
): Promise<BoundedFactCount> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.archivedAt),
	];
	if (currentFacts) conditions.push(...currentFactConditions(currentFacts));
	const live = db
		.select({ one: sql<number>`1`.as("one") })
		.from(memoryFacts)
		.where(and(...conditions))
		.limit(cap + 1)
		.as("live_facts");
	const [row] = await db.select({ value: count() }).from(live).limit(1);
	const value = row?.value ?? 0;
	return { count: Math.min(value, cap), capped: value > cap };
}

/**
 * List up to `limit` current core facts of one domain, least recently
 * accessed first (falling back to creation time). Promotion uses this to
 * enforce the per-domain core cap; a confidence-ordered search would let
 * higher-confidence active facts crowd core facts out of the page.
 */
export async function listCoreFactsByDomainOldestFirst(
	db: DbClient,
	tenantScope: TenantScope,
	domainId: string,
	limit: number,
): Promise<MemoryFact[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	return db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.priority, "core"),
				notLearnedInChat(),
				isNull(memoryFacts.archivedAt),
				// Unary plus keeps the planner on idx_memory_facts_priority_rank,
				// which reads only the organization's core facts. The domain and
				// live-fact indexes would read every live fact of a busy domain
				// or organization and sort it.
				sql`${memoryFacts.domainId} = ${domainId}`,
				sql`${memoryFacts.validTo} IS NULL`,
				not(eq(memoryFacts.memoryScope, "graph"))!,
				not(eq(memoryFacts.usePolicy, "do_not_inject_automatically"))!,
				notWaitingRule(),
			),
		)
		.orderBy(
			sql`coalesce(${memoryFacts.lastAccessedAt}, ${memoryFacts.createdAt}) ASC NULLS FIRST`,
			asc(memoryFacts.id),
		)
		.limit(boundedLimit(limit));
}
