import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonRead } from "../../core-store/dialect";
import { memoryFacts as d1MemoryFacts } from "../../schema/memory-facts";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { freshReadMarkExists } from "../read-marks";
import type { FactChangeRecorder } from "./fact-change-recorder";
import { cappedLifecycleFactIds } from "./fact-lifecycle-budget";

/** Promote retrieved probation facts unless the evidence check rejected them. */
export async function promoteFromProbation(
	db: DbClient,
	tenantScope: TenantScope,
	minAccessCount: number = 1,
	recordChange?: FactChangeRecorder,
): Promise<number> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions: SQL<unknown>[] = [
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.status, "probation"),
		isNull(memoryFacts.archivedAt),
		sql`${memoryFacts.validTo} IS NULL`,
		sql`${memoryFacts.accessCount} >= ${minAccessCount}`,
		// The afterTurn bridge writes observation:// facts. Use earns
		// promotion like any other fact; only an observation the evidence
		// check found unsupported stays probationary. Malformed metadata
		// cannot prove it passed, so it also stays.
		coreStore(db) === "postgres"
			? sql`(COALESCE(${memoryFacts.source}, '') NOT LIKE 'observation://%' OR coalesce(${jsonRead(db, memoryFacts.metadata, ["memoryQuality", "verdict"])}, '') NOT IN ('unsupported', 'transient_or_unsupported'))`
			: sql`CASE WHEN COALESCE(${memoryFacts.source}, '') LIKE 'observation://%'
			THEN CASE WHEN json_valid(COALESCE(${memoryFacts.metadata}, '{}'))
				THEN COALESCE(json_extract(COALESCE(${memoryFacts.metadata}, '{}'), '$.memoryQuality.verdict'), '')
					NOT IN ('unsupported', 'transient_or_unsupported')
				ELSE 0 END
		ELSE 1 END`,
	];
	const updatedAt = new Date().toISOString();
	const cappedIds = await cappedLifecycleFactIds(
		db,
		orgId,
		conditions,
		recordChange,
	);
	if (cappedIds) {
		if (cappedIds.length === 0) return 0;
		const rows = await db
			.update(memoryFacts)
			.set({ status: "active", updatedAt })
			.where(and(...conditions, anyIds(db, memoryFacts.id, cappedIds)))
			.returning();
		for (const fact of rows) await recordChange?.(fact);
		return rows.length;
	}
	const mutation = db
		.update(memoryFacts)
		.set({ status: "active", updatedAt })
		.where(and(...conditions));
	if (!recordChange)
		return (await mutation.returning({ id: memoryFacts.id })).length;
	const rows = await mutation.returning();
	for (const fact of rows) await recordChange(fact);
	return rows.length;
}

/**
 * Expire stale probation facts that were never accessed within the probation window.
 */
export async function expireProbation(
	db: DbClient,
	tenantScope: TenantScope,
	maxAgeDays: number = 7,
	recordChange?: FactChangeRecorder,
): Promise<{ count: number; expiredIds: string[] }> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const cutoff = new Date(
		Date.now() - maxAgeDays * 24 * 60 * 60 * 1000,
	).toISOString();
	// A lesson read within the probation window is accessed, even when the
	// access never reached access_count: reads leave a daily date in
	// read_marks (kind 'lesson').
	const lessonReadCutoff = cutoff.slice(0, 10);
	// Same lifecycle bump as archiveLowConfidence. Starker here: the sibling that
	// handles the opposite transition, promoteFromProbation, already sets
	// updatedAt — so promoted facts surfaced in freshness-ordered samples and
	// expired ones did not.
	const expiredAt = new Date().toISOString();
	const conditions: SQL<unknown>[] = [
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.status, "probation"),
		isNull(memoryFacts.archivedAt),
		sql`${memoryFacts.accessCount} = 0`,
		sql`${memoryFacts.createdAt} < ${cutoff}`,
		sql`NOT ${freshReadMarkExists({
			organizationId: orgId,
			kind: "lesson",
			rowId: memoryFacts.id,
			sinceDate: lessonReadCutoff,
		})}`,
	];
	const cappedIds = await cappedLifecycleFactIds(
		db,
		orgId,
		conditions,
		recordChange,
	);
	if (cappedIds) {
		if (cappedIds.length === 0) return { count: 0, expiredIds: [] };
		const rows = await db
			.update(memoryFacts)
			.set({ archivedAt: expiredAt, updatedAt: expiredAt })
			.where(and(...conditions, anyIds(db, memoryFacts.id, cappedIds)))
			.returning();
		for (const fact of rows) await recordChange?.(fact);
		return { count: rows.length, expiredIds: rows.map((row) => row.id) };
	}
	const mutation = db
		.update(memoryFacts)
		.set({ archivedAt: expiredAt, updatedAt: expiredAt })
		.where(and(...conditions));
	const rows = recordChange
		? await mutation.returning().then(async (facts) => {
				for (const fact of facts) await recordChange(fact);
				return facts.map(({ id }) => ({ id }));
			})
		: await mutation.returning({ id: memoryFacts.id });
	return { count: rows.length, expiredIds: rows.map((r) => r.id) };
}

export async function resetCollapsedConfidence(
	db: DbClient,
	tenantScope: TenantScope,
	resetTo: number = 0.8,
	factIds?: string[],
): Promise<number> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	if (factIds?.length === 0) return 0;
	const selection =
		factIds === undefined ? undefined : anyIds(db, memoryFacts.id, factIds);
	// Detect collapse: if average confidence of non-archived facts is < 0.1, reset all to resetTo
	const avgResult = await db
		.select({ avg: sql<number>`AVG(${memoryFacts.confidence})` })
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				isNull(memoryFacts.archivedAt),
				selection,
			),
		);

	const avgConfidence = Number(avgResult[0]?.avg ?? 1.0);
	console.log(
		`[MemoryGraph] Average confidence: ${avgConfidence} (raw: ${avgResult[0]?.avg})`,
	);
	if (avgConfidence >= 0.1) return 0;

	console.warn(
		`[MemoryGraph] CONFIDENCE COLLAPSE DETECTED: avg=${avgConfidence.toFixed(4)}. Resetting non-archived facts to ${resetTo}.`,
	);

	const result = await db
		.update(memoryFacts)
		.set({
			confidence: resetTo,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				isNull(memoryFacts.archivedAt),
				selection,
			),
		)
		.returning({ id: memoryFacts.id });

	return result.length;
}
