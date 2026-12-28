import {
	memoryDomains,
	memoryEdges,
	memoryFacts,
} from "../../schema-pg/tables/memory";
import { tediCuriosityQueue } from "../../schema-pg/tables/tedis";
/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";

export interface MemoryHealthExtended {
	totalFacts: number;
	activeFacts: number;
	archivedFacts: number;
	totalGaps: number;
	totalOpinions: number;
	totalEdges: number;
	totalDomains: number;
	avgConfidence: number;
	orphanRatio: number;
	staleFacts: number;
	contradictions: number;
	curiosityQueue: {
		queued: number;
		exploring: number;
		completedTotal: number;
	};
}

/** The reads behind the Brain figures; the production plan report runs them too. */
export function buildMemoryHealthReads(
	db: DbQueryClient,
	tenantScope: TenantScope,
) {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const sixtyDaysAgo = new Date(
		Date.now() - 60 * 24 * 60 * 60 * 1000,
	).toISOString();

	const active = sql`${memoryFacts.archivedAt} IS NULL`;
	const count = (where: SQL) =>
		sql<number>`count(*) FILTER (WHERE ${where})`.mapWith(Number);
	// One read of the facts and one of their edges: an organization can hold
	// hundreds of thousands, and each further figure would read them all again.
	return [
		db
			.select({
				active: count(active).as("health_active"),
				archived: count(sql`${memoryFacts.archivedAt} IS NOT NULL`).as(
					"health_archived",
				),
				gaps: count(sql`${active} AND ${memoryFacts.factType} = 'gap'`).as(
					"health_gaps",
				),
				opinions: count(
					sql`${active} AND ${memoryFacts.factType} = 'opinion'`,
				).as("health_opinions"),
				avgConfidence:
					sql<number>`COALESCE(avg(${memoryFacts.confidence}) FILTER (WHERE ${active}), 0)`
						.mapWith(Number)
						.as("health_avg_confidence"),
				// Not accessed in 60 days.
				stale: count(
					sql`${active} AND COALESCE(${memoryFacts.lastAccessedAt}, ${memoryFacts.createdAt}) < ${sixtyDaysAgo}`,
				).as("health_stale"),
			})
			.from(memoryFacts)
			.where(eq(memoryFacts.organizationId, orgId)),
		// Edges carry no organization, so they are joined through their fact.
		db
			.select({
				total: sql<number>`count(*)`.mapWith(Number).as("health_edges"),
				linkedFacts: sql<number>`count(DISTINCT ${memoryEdges.sourceFactId})`
					.mapWith(Number)
					.as("health_linked_facts"),
				contradictions: count(
					sql`${memoryEdges.relationType} = 'contradicts'`,
				).as("health_contradictions"),
			})
			.from(memoryEdges)
			.innerJoin(memoryFacts, eq(memoryEdges.sourceFactId, memoryFacts.id))
			.where(eq(memoryFacts.organizationId, orgId)),
		db
			.select({
				total: sql<number>`count(*)`.mapWith(Number).as("health_domains"),
			})
			.from(memoryDomains)
			.where(eq(memoryDomains.organizationId, orgId)),
		db
			.select({
				status: tediCuriosityQueue.status,
				count: sql<number>`count(*)`.mapWith(Number).as("health_curiosity"),
			})
			.from(tediCuriosityQueue)
			.where(eq(tediCuriosityQueue.organizationId, orgId))
			.groupBy(tediCuriosityQueue.status),
	] as const;
}

export async function getMemoryHealthExtended(
	db: DbClient,
	tenantScope: TenantScope,
): Promise<MemoryHealthExtended> {
	const [factRows, edgeRows, domainRows, curiosityStatsResult] = await db.batch(
		buildMemoryHealthReads(db, tenantScope),
	);

	const facts = factRows[0];
	const edges = edgeRows[0];
	const activeFacts = facts?.active ?? 0;
	const archivedFacts = facts?.archived ?? 0;
	const linkedCount = edges?.linkedFacts ?? 0;

	const orphanRatio = activeFacts > 0 ? 1 - linkedCount / activeFacts : 0;

	const curiosityMap: Record<string, number> = {};
	for (const row of curiosityStatsResult) {
		curiosityMap[row.status] = row.count;
	}

	return {
		totalFacts: activeFacts + archivedFacts,
		activeFacts,
		archivedFacts,
		totalGaps: facts?.gaps ?? 0,
		totalOpinions: facts?.opinions ?? 0,
		totalEdges: edges?.total ?? 0,
		totalDomains: domainRows[0]?.total ?? 0,
		avgConfidence: facts?.avgConfidence ?? 0,
		orphanRatio,
		staleFacts: facts?.stale ?? 0,
		contradictions: edges?.contradictions ?? 0,
		curiosityQueue: {
			queued: curiosityMap.queued ?? 0,
			exploring: curiosityMap.exploring ?? 0,
			completedTotal: curiosityMap.completed ?? 0,
		},
	};
}

// ============================================================================
// Auto-Link Facts
// ============================================================================
