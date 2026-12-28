import { memoryDomains, memoryFacts } from "../../schema-pg/tables/memory";
/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { and, desc, eq, isNull, not, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { type MemoryFact } from "../../schema/memory-facts";
import { readableFactVisibility } from "./fact-search";
import { notWaitingRule } from "./recall-query";

export async function listGaps(
	db: DbClient,
	tenantScope: TenantScope,
	options?: {
		domainId?: string;
		severity?: string;
		tediId?: string;
		callerTediId?: string;
		limit?: number;
	},
): Promise<MemoryFact[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.factType, "gap"),
		isNull(memoryFacts.archivedAt),
		readableFactVisibility(options?.callerTediId),
		notWaitingRule(),
	];

	if (options?.domainId) {
		conditions.push(eq(memoryFacts.domainId, options.domainId));
	}
	if (options?.tediId) {
		conditions.push(eq(memoryFacts.tediId, options.tediId));
	}

	if (options?.severity) {
		conditions.push(
			sql`${memoryFacts.metadata} #>> '{severity}' = ${options.severity}`,
		);
	}

	return db
		.select()
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(desc(memoryFacts.confidence), desc(memoryFacts.createdAt))
		.limit(options?.limit ?? 50);
}

export async function getGapStats(
	db: DbClient,
	tenantScope: TenantScope,
): Promise<{
	totalGaps: number;
	resolvedGaps: number;
	byDomain: Record<string, number>;
	bySeverity: Record<string, number>;
}> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const activeGaps = and(
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.factType, "gap"),
		isNull(memoryFacts.archivedAt),
	);
	const severity = sql<string>`coalesce(cast(${memoryFacts.metadata} #>> '{severity}' as text), 'unknown')`;

	const [resolvedGaps, byDomainRows, bySeverityRows] = await Promise.all([
		// Resolved gaps (archived gap facts)
		db.$count(
			memoryFacts,
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.factType, "gap"),
				not(isNull(memoryFacts.archivedAt)),
			),
		),

		// By domain
		db
			.select({
				domainName: memoryDomains.name,
				count: sql<number>`count(*)`.mapWith(Number),
			})
			.from(memoryFacts)
			.innerJoin(
				memoryDomains,
				and(
					eq(memoryFacts.domainId, memoryDomains.id),
					eq(memoryFacts.organizationId, memoryDomains.organizationId),
				),
			)
			.where(activeGaps)
			.groupBy(memoryDomains.name),

		db
			.select({ severity, count: sql<number>`count(*)`.mapWith(Number) })
			.from(memoryFacts)
			.where(activeGaps)
			.groupBy(severity),
	]);

	const byDomain: Record<string, number> = {};
	for (const row of byDomainRows) {
		byDomain[row.domainName] = row.count;
	}

	return {
		totalGaps: bySeverityRows.reduce((total, row) => total + row.count, 0),
		resolvedGaps,
		byDomain,
		bySeverity: Object.fromEntries(
			bySeverityRows.map((row) => [row.severity, row.count]),
		),
	};
}

// ============================================================================
// Curiosity Queue
// ============================================================================
