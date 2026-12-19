/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { coreTable } from "../../core-store/client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	memoryDomains as d1MemoryDomains,
	memoryFacts as d1MemoryFacts,
} from "../../schema/memory-facts";
import { memoryEdges as d1MemoryEdges } from "../../schema/memory-edges";

export interface MemoryGraphStats {
	totalFacts: number;
	totalEdges: number;
	totalDomains: number;
	factsByType: Record<string, number>;
	factsByDomain: Record<string, number>;
	avgConfidence: number;
}

export async function getMemoryGraphStats(
	db: DbClient,
	tenantScope: TenantScope,
): Promise<MemoryGraphStats> {
	const memoryDomains = coreTable(db, d1MemoryDomains);
	const memoryEdges = coreTable(db, d1MemoryEdges);
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	// Run all independent queries in parallel
	const [edgeResult, totalDomains, byType, byDomain, avgResult] =
		await Promise.all([
			// Count edges (join through facts to scope by org)
			db
				.select({ count: sql<number>`count(*)`.mapWith(Number) })
				.from(memoryEdges)
				.innerJoin(memoryFacts, eq(memoryEdges.sourceFactId, memoryFacts.id))
				.where(eq(memoryFacts.organizationId, orgId)),
			// Count domains
			db.$count(memoryDomains, eq(memoryDomains.organizationId, orgId)),
			// Facts by type
			db
				.select({
					factType: memoryFacts.factType,
					count: sql<number>`count(*)`.mapWith(Number),
				})
				.from(memoryFacts)
				.where(
					and(
						eq(memoryFacts.organizationId, orgId),
						isNull(memoryFacts.archivedAt),
					),
				)
				.groupBy(memoryFacts.factType),
			// Facts by domain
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
				.where(
					and(
						eq(memoryFacts.organizationId, orgId),
						isNull(memoryFacts.archivedAt),
					),
				)
				.groupBy(memoryDomains.name),
			// Average confidence
			db
				.select({
					avg: sql<number>`COALESCE(avg(${memoryFacts.confidence}), 0)`,
				})
				.from(memoryFacts)
				.where(
					and(
						eq(memoryFacts.organizationId, orgId),
						isNull(memoryFacts.archivedAt),
					),
				),
		]);

	const totalEdges = edgeResult[0]?.count ?? 0;

	// The per-type counts already cover every active fact; a separate count
	// would read the same rows again.
	const factsByType: Record<string, number> = {};
	let totalFacts = 0;
	for (const row of byType) {
		factsByType[row.factType] = row.count;
		totalFacts += row.count;
	}

	const factsByDomain: Record<string, number> = {};
	for (const row of byDomain) {
		factsByDomain[row.domainName] = row.count;
	}

	const avgConfidence = avgResult[0]?.avg ?? 0;

	return {
		totalFacts,
		totalEdges,
		totalDomains,
		factsByType,
		factsByDomain,
		avgConfidence,
	};
}

/**
 * Get all active (non-archived) facts for an org, optionally filtered by tediId/domain.
 * Used for vector reindex operations.
 */
