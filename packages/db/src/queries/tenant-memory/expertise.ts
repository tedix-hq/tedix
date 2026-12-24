/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { and, count, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { memoryDomains, memoryFacts } from "../../schema/memory-facts";
import {
	type ExpertiseLevel,
	type NewTediExpertise,
	type TediExpertise,
	tediExpertise,
} from "../../schema/tedi-expertise";

export type { ExpertiseLevel };

async function upsertExpertise(
	db: DbClient,
	tenantScope: TenantScope,
	input: Omit<
		NewTediExpertise,
		"id" | "createdAt" | "updatedAt" | "lastActivityAt"
	> & { id?: string },
): Promise<TediExpertise> {
	tenantScope = normalizeTenantScope(tenantScope);
	const now = new Date().toISOString();
	const existing = await db.query.tediExpertise.findFirst({
		where: { tediId: input.tediId, domainId: input.domainId },
	});

	if (existing) {
		const [updated] = await db
			.update(tediExpertise)
			.set({
				factCount: input.factCount,
				avgConfidence: input.avgConfidence,
				expertiseLevel: input.expertiseLevel,
				lastActivityAt: now,
				updatedAt: now,
			})
			.where(eq(tediExpertise.id, existing.id))
			.returning();
		if (!updated) throw new Error(`Failed to update expertise: ${existing.id}`);
		return updated;
	}

	const id = input.id ?? crypto.randomUUID();
	const [created] = await db
		.insert(tediExpertise)
		.values({
			id,
			tediId: input.tediId,
			domainId: input.domainId,
			factCount: input.factCount ?? 0,
			avgConfidence: input.avgConfidence ?? 0,
			expertiseLevel: input.expertiseLevel ?? "novice",
			lastActivityAt: now,
			createdAt: now,
			updatedAt: now,
		})
		.returning();
	if (!created) throw new Error(`Failed to create expertise: ${id}`);
	return created;
}
export async function getExpertise(
	db: DbClient,
	tenantScope: TenantScope,
	tediId: string,
	domainId?: string,
): Promise<
	(TediExpertise & { domainName: string | null; competenceScore: number })[]
> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	const conditions = [eq(tediExpertise.tediId, tediId)];
	if (domainId) {
		conditions.push(eq(tediExpertise.domainId, domainId));
	}
	const rows = await db
		.select({
			id: tediExpertise.id,
			tediId: tediExpertise.tediId,
			domainId: tediExpertise.domainId,
			factCount: tediExpertise.factCount,
			avgConfidence: tediExpertise.avgConfidence,
			expertiseLevel: tediExpertise.expertiseLevel,
			lastActivityAt: tediExpertise.lastActivityAt,
			createdAt: tediExpertise.createdAt,
			updatedAt: tediExpertise.updatedAt,
			domainName: memoryDomains.name,
		})
		.from(tediExpertise)
		.innerJoin(
			memoryDomains,
			and(
				eq(memoryDomains.id, tediExpertise.domainId),
				eq(memoryDomains.organizationId, organizationId),
			),
		)
		.where(and(...conditions));

	// Compute weighted competence scores from memory_facts:
	// competenceScore = AVG(confidence * usageBoost) per domain
	// where usageBoost = clamp(0.3, usageCount / max(1, accessCount), 2.0)
	const domainIds = rows.map((r) => r.domainId).filter(Boolean) as string[];
	const competenceMap = new Map<string, number>();

	if (domainIds.length > 0) {
		const least = sql`MIN`;
		const greatest = sql`MAX`;
		const competenceRows = await db
			.select({
				domainId: memoryFacts.domainId,
				competenceScore: sql<number>`COALESCE(AVG(
					${memoryFacts.confidence} * ${least}(2.0, ${greatest}(0.3, CAST(COALESCE(${memoryFacts.usageCount}, 0) AS REAL) / ${greatest}(1, COALESCE(${memoryFacts.accessCount}, 1))))
				), 0)`,
			})
			.from(memoryFacts)
			.where(
				and(
					eq(memoryFacts.organizationId, organizationId),
					and(eq(memoryFacts.tediId, tediId), isNull(memoryFacts.archivedAt)),
				),
			)
			.groupBy(memoryFacts.domainId);
		for (const row of competenceRows) {
			if (row.domainId) {
				competenceMap.set(row.domainId, row.competenceScore ?? 0);
			}
		}
	}

	return rows.map((row) => ({
		...row,
		competenceScore: competenceMap.get(row.domainId) ?? 0,
	}));
}

function calculateExpertiseLevel(
	factCount: number,
	avgConfidence: number,
): ExpertiseLevel {
	if (factCount >= 41 && avgConfidence > 0.7) return "expert";
	if (factCount >= 16) return "proficient";
	if (factCount >= 6) return "familiar";
	return "novice";
}
/** Full recounts stay correct but cost one index walk per fact learned; a
 * row refreshed within this window is advanced arithmetically instead. */

export async function recalculateExpertise(
	db: DbClient,
	tenantScope: TenantScope,
	tediId: string,
	domainId: string,
): Promise<TediExpertise> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	const result = await db
		.select({
			factCount: count(),
			avgConf: sql<number>`COALESCE(avg(${memoryFacts.confidence}), 0)`,
		})
		// Keep the exact recount on the covering live-fact index, even with stale statistics.
		.from(sql`${memoryFacts} INDEXED BY idx_memory_facts_expertise_live`)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				and(
					eq(memoryFacts.tediId, tediId),
					eq(memoryFacts.domainId, domainId),
					isNull(memoryFacts.archivedAt),
				),
			),
		);

	const fc = result[0]?.factCount ?? 0;
	const ac = result[0]?.avgConf ?? 0;
	const level = calculateExpertiseLevel(fc, ac);

	return upsertExpertise(db, tenantScope, {
		tediId,
		domainId,
		factCount: fc,
		avgConfidence: ac,
		expertiseLevel: level,
	});
}
