/**
 * Memory Graph Query Helpers
 * CRUD operations for the knowledge graph — facts, edges, and domains.
 */

import { coreStore } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

import { and, count, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	type ExpertiseLevel,
	type NewTediExpertise,
	type TediExpertise,
	tediExpertise as d1TediExpertise,
} from "../../schema/tedi-expertise";
import {
	memoryDomains as d1MemoryDomains,
	memoryFacts as d1MemoryFacts,
} from "../../schema/memory-facts";

export type { ExpertiseLevel };

async function upsertExpertise(
	db: DbClient,
	tenantScope: TenantScope,
	input: Omit<
		NewTediExpertise,
		"id" | "createdAt" | "updatedAt" | "lastActivityAt"
	> & { id?: string },
): Promise<TediExpertise> {
	const tediExpertise = coreTable(db, d1TediExpertise);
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
	const memoryDomains = coreTable(db, d1MemoryDomains);
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const tediExpertise = coreTable(db, d1TediExpertise);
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
		const least = coreStore(db) === "postgres" ? sql`least` : sql`MIN`;
		const greatest = coreStore(db) === "postgres" ? sql`greatest` : sql`MAX`;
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
const EXPERTISE_RECOUNT_AFTER_MS = 60 * 60 * 1000;

/**
 * Record one newly learned, unarchived fact in the tedi's expertise for its
 * domain. A row recounted within the last hour moves by one fact (running
 * average); older or missing rows get the full recount, which also corrects
 * any drift from archived or re-scored facts in between.
 */
export async function noteFactLearned(
	db: DbClient,
	tenantScope: TenantScope,
	tediId: string,
	domainId: string,
	confidence: number,
): Promise<TediExpertise> {
	const existing = await db.query.tediExpertise.findFirst({
		where: { tediId, domainId },
	});
	const refreshedAt = existing?.updatedAt
		? Date.parse(existing.updatedAt)
		: Number.NaN;
	if (!existing || Date.now() - refreshedAt > EXPERTISE_RECOUNT_AFTER_MS)
		return recalculateExpertise(db, tenantScope, tediId, domainId);
	const factCount = existing.factCount + 1;
	const avgConfidence =
		(existing.avgConfidence * existing.factCount + confidence) / factCount;
	return upsertExpertise(db, tenantScope, {
		tediId,
		domainId,
		factCount,
		avgConfidence,
		expertiseLevel: calculateExpertiseLevel(factCount, avgConfidence),
	});
}

export async function recalculateExpertise(
	db: DbClient,
	tenantScope: TenantScope,
	tediId: string,
	domainId: string,
): Promise<TediExpertise> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const result = await db
		.select({
			factCount: count(),
			avgConf: sql<number>`COALESCE(avg(${memoryFacts.confidence}), 0)`,
		})
		// Keep the exact recount on the covering live-fact index, even with stale statistics.
		.from(
			coreStore(db) === "postgres"
				? memoryFacts
				: sql`${memoryFacts} INDEXED BY idx_memory_facts_expertise_live`,
		)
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
