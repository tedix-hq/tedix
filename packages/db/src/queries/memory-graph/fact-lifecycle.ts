import { memoryFacts } from "../../schema-pg/tables/memory";

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import { refreshConsolidatedForFact } from "./consolidation";

import { freshReadMarkExists } from "../read-marks";
import type { FactChangeRecorder } from "./fact-change-recorder";
import { cappedLifecycleFactIds } from "./fact-lifecycle-budget";
import * as probation from "./fact-probation";
import { stillUnreviewed, type UnreviewedFact } from "./facts";

export async function decayConfidence(
	db: DbClient,
	tenantScope: TenantScope,
	decayFactor: number = 0.99,
	minConfidence: number = 0.1,
	options?: {
		tediId?: string;
		domainId?: string;
		factIds?: string[];
		/** Rows per UPDATE statement. */
		chunkRows?: number;
		/** Stop starting new chunks after this long; the next run continues. */
		budgetMs?: number;
	},
): Promise<number> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	if (options?.factIds?.length === 0) return 0;
	// Usage-reinforced decay: facts with high usage decay slower, unused facts decay faster.
	// Linear approximation:
	//   effective_decay = 1 - (1 - decayFactor) / usageBoost
	// where usageBoost = clamp(0.3, usageCount / max(1, accessCount), 2.0)
	// - usageBoost ~2.0 (frequently used) → decay 0.9975 (slower)
	// - usageBoost ~0.3 (retrieved but never used) → decay 0.9833 (faster)
	// - usageBoost ~1.0 (balanced) → decay 0.995 (baseline)
	// Only decay facts not accessed/verified in 7+ days,
	// and only if they haven't already been decayed today (updatedAt guard).
	const now = new Date();
	const sevenDaysAgo = new Date(
		now.getTime() - 7 * 24 * 60 * 60 * 1000,
	).toISOString();
	const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
	// A lesson read within the decay window is not stale: lesson reads leave a
	// daily date in read_marks even when they never bump last_accessed_at.
	const lessonReadCutoff = sevenDaysAgo.slice(0, 10);

	const baseConditions = [
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.archivedAt),
		sql`${memoryFacts.validTo} IS NULL`,
		sql`COALESCE(${memoryFacts.lastVerifiedAt}, ${memoryFacts.lastAccessedAt}, ${memoryFacts.createdAt}) < ${sevenDaysAgo}`,
		sql`${memoryFacts.updatedAt} < ${oneDayAgo}`,
		sql`NOT ${freshReadMarkExists({
			organizationId: orgId,
			kind: "lesson",
			rowId: memoryFacts.id,
			sinceDate: lessonReadCutoff,
		})}`,
	];

	if (options?.tediId) {
		baseConditions.push(eq(memoryFacts.tediId, options.tediId));
	}
	if (options?.domainId) {
		baseConditions.push(eq(memoryFacts.domainId, options.domainId));
	}

	if (options?.factIds)
		baseConditions.push(
			sql`${memoryFacts.id} = ANY(${sql.param(options.factIds)}::text[])`,
		);

	// Usage boost = clamp(0.3, usageCount/max(1,accessCount), 2.0)
	const min = sql`least`;
	const max = sql`greatest`;
	const usageBoostSql = sql`${min}(2.0, ${max}(0.3, CAST(COALESCE(${memoryFacts.usageCount}, 0) AS REAL) / ${max}(1, COALESCE(${memoryFacts.accessCount}, 1))))`;

	const loss = sql`CASE WHEN ${memoryFacts.priority} = 'core' THEN ${(1 - decayFactor) / 10} ELSE ${1 - decayFactor} END`;
	const confidence = sql`${max}(${minConfidence}, ${memoryFacts.confidence} * (1.0 - (${loss})::double precision / ${usageBoostSql}))`;

	// One org-wide UPDATE rewrote every stale fact of the tenant (and all of
	// memory_facts' indexes) in a single statement: ~55-60 s for the largest
	// organization, past the 60 s statement timeout (57014, 14 Dec 2026), and
	// the step's retries then queued behind the still-running statement's row
	// locks. Decay in short chunks instead: each chunk commits on its own, a
	// decayed row leaves the `updated_at < oneDayAgo` set, so a later chunk or
	// the next run continues where this one stopped. A concurrent run blocks
	// on at most one chunk and then re-checks the guard instead of decaying
	// the same rows twice.
	const chunkRows = Math.max(1, options?.chunkRows ?? DECAY_CHUNK_ROWS);
	const deadline = Date.now() + (options?.budgetMs ?? DECAY_BUDGET_MS);
	let decayed = 0;
	// Rows before the last chunk's updated_at that were not selected failed
	// the read-mark or recency filter; skip them instead of rescanning.
	let fromUpdatedAt: string | null = null;
	for (;;) {
		const candidates = await db
			.select({ id: memoryFacts.id, updatedAt: memoryFacts.updatedAt })
			.from(memoryFacts)
			.where(
				and(
					...baseConditions,
					fromUpdatedAt === null
						? undefined
						: sql`${memoryFacts.updatedAt} >= ${fromUpdatedAt}`,
				),
			)
			.orderBy(
				asc(memoryFacts.updatedAt),
				asc(memoryFacts.createdAt),
				asc(memoryFacts.id),
			)
			.limit(chunkRows);
		if (candidates.length === 0) break;
		const rows = await db
			.update(memoryFacts)
			.set({ confidence, updatedAt: now.toISOString() })
			.where(
				and(
					...baseConditions,
					sql`${memoryFacts.id} = ANY(${sql.param(candidates.map((row) => row.id))}::text[])`,
				),
			)
			.returning({ id: memoryFacts.id });
		decayed += rows.length;
		if (candidates.length < chunkRows || Date.now() >= deadline) break;
		fromUpdatedAt = candidates.at(-1)?.updatedAt ?? null;
	}
	return decayed;
}

/** Small enough that one chunk's UPDATE stays far below the statement timeout. */
const DECAY_CHUNK_ROWS = 500;
/** Leaves room inside the reflection workflow's 30 s decay step. */
const DECAY_BUDGET_MS = 15_000;

export async function archiveLowConfidence(
	db: DbClient,
	tenantScope: TenantScope,
	threshold: number = 0.2,
	options?: { tediId?: string; domainId?: string; factIds?: string[] },
	recordChange?: FactChangeRecorder,
): Promise<{ count: number; archivedIds: string[] }> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	if (options?.factIds?.length === 0) return { count: 0, archivedIds: [] };
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		isNull(memoryFacts.archivedAt),
		sql`${memoryFacts.confidence} < ${threshold}`,
		// Human-confirmed rules stay active even if their confidence decays.
		sql`(
			${memoryFacts.topicKey} LIKE 'learning-feed:%'
			AND ${memoryFacts.reviewStatus} = 'confirmed'
			AND ${memoryFacts.status} = 'active'
			AND ${memoryFacts.usePolicy} IN ('can_use_as_instruction', 'requires_user_confirmation')
			AND ${memoryFacts.validTo} IS NULL
			AND (${memoryFacts.metadata} #> '{learningFeed,autoConfirmed}') IS DISTINCT FROM 'true'::jsonb
		) IS NOT TRUE`,
	];
	if (options?.factIds)
		conditions.push(
			sql`${memoryFacts.id} = ANY(${sql.param(options.factIds)}::text[])`,
		);

	if (options?.tediId) {
		conditions.push(eq(memoryFacts.tediId, options.tediId));
	}
	if (options?.domainId) {
		conditions.push(eq(memoryFacts.domainId, options.domainId));
	}

	// Archiving is a lifecycle content change, so it bumps updatedAt like its
	// siblings invalidateFact and promoteFromProbation do. Without it the
	// lifecycle parity gate cannot see its own work: that gate samples archived
	// rows ordered by desc(COALESCE(updatedAt, createdAt)) capped at 25
	// (graph-projection-health.ts), so a fact archived with a month-old timestamp
	// sorts out of the sample — the check that verifies archival reached Neo4j is
	// least likely to look at the rows that were just archived.
	const archivedAt = new Date().toISOString();
	const cappedIds = await cappedLifecycleFactIds(
		db,
		orgId,
		conditions,
		recordChange,
	);
	if (cappedIds) {
		if (cappedIds.length === 0) return { count: 0, archivedIds: [] };
		const rows = await db
			.update(memoryFacts)
			.set({ archivedAt, updatedAt: archivedAt })
			.where(
				and(
					...conditions,
					sql`${memoryFacts.id} = ANY(${sql.param(cappedIds)}::text[])`,
				),
			)
			.returning();
		for (const fact of rows) await recordChange?.(fact);
		return { count: rows.length, archivedIds: rows.map((row) => row.id) };
	}
	const mutation = db
		.update(memoryFacts)
		.set({ archivedAt, updatedAt: archivedAt })
		.where(and(...conditions));
	const rows = recordChange
		? await mutation.returning().then(async (facts) => {
				for (const fact of facts) await recordChange(fact);
				return facts.map(({ id }) => ({ id }));
			})
		: await mutation.returning({ id: memoryFacts.id });
	return { count: rows.length, archivedIds: rows.map((r) => r.id) };
}

/**
 * Bi-temporal invalidation: mark a fact as no longer valid without deleting it.
 * Sets validTo = now, preserving history for provenance queries. A fact that
 * is missing or already invalid keeps its first validTo, records no change,
 * and spends no change budget.
 */
export async function invalidateFact(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	reason?: string,
	recordChange?: FactChangeRecorder,
	unreviewedSince?: UnreviewedFact,
): Promise<boolean> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	const stillValid = and(
		eq(memoryFacts.organizationId, organizationId),
		eq(memoryFacts.id, factId),
		isNull(memoryFacts.validTo),
		unreviewedSince && stillUnreviewed(unreviewedSince),
	);
	if (recordChange?.reserve) {
		const [eligible] = await db
			.select({ id: memoryFacts.id })
			.from(memoryFacts)
			.where(stillValid);
		if (!eligible) return false;
		if ((await recordChange.reserve(organizationId, 1)) === 0) return false;
	}
	const now = new Date().toISOString();
	const [fact] = await db
		.update(memoryFacts)
		.set({
			validTo: now,
			updatedAt: now,
			metadata: reason
				? sql`jsonb_set(coalesce(${memoryFacts.metadata}, '{}'::jsonb), '{invalidationReason}', to_jsonb(${reason}::text))`
				: undefined,
		})
		.where(stillValid)
		.returning();
	if (!fact) return false;
	await refreshConsolidatedForFact(db, tenantScope, factId);
	await recordChange?.(fact);
	return true;
}

export function promoteFromProbation(
	db: DbClient,
	tenantScope: TenantScope,
	minAccessCount?: number,
	recordChange?: FactChangeRecorder,
): Promise<number> {
	return probation.promoteFromProbation(
		db,
		tenantScope,
		minAccessCount,
		recordChange,
	);
}

export function expireProbation(
	db: DbClient,
	tenantScope: TenantScope,
	maxAgeDays?: number,
	recordChange?: FactChangeRecorder,
): Promise<{ count: number; expiredIds: string[] }> {
	return probation.expireProbation(db, tenantScope, maxAgeDays, recordChange);
}

export function resetCollapsedConfidence(
	db: DbClient,
	tenantScope: TenantScope,
	resetTo?: number,
	factIds?: string[],
): Promise<number> {
	return probation.resetCollapsedConfidence(db, tenantScope, resetTo, factIds);
}
