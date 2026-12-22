import { and, desc, eq, gte, isNotNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type MuscleMemoryKind,
	type MuscleMemoryOrigin,
	type NewTediMuscleMemoryItem,
	type TediMuscleMemoryItem,
	tediMuscleMemory as d1MuscleMemory,
} from "../../schema/cognitive";
import { SKILL_PROVEN_MIN_SUCCESSES } from "../skill-lifecycle-types";

export type { MuscleMemoryKind, MuscleMemoryOrigin };

export async function listMuscleMemory(
	db: DbClient,
	orgId: string,
	tediId: string,
	options?: {
		includeUnproven?: boolean;
		kind?: MuscleMemoryKind;
		limit?: number;
	},
): Promise<TediMuscleMemoryItem[]> {
	const tediMuscleMemory = coreTable(db, d1MuscleMemory);
	const conditions = [
		eq(tediMuscleMemory.organizationId, orgId),
		eq(tediMuscleMemory.tediId, tediId),
	];
	if (options?.kind) {
		conditions.push(eq(tediMuscleMemory.kind, options.kind));
	}
	if (!options?.includeUnproven) {
		conditions.push(
			or(
				isNotNull(tediMuscleMemory.sourceSkillId),
				and(
					gte(tediMuscleMemory.successCount, SKILL_PROVEN_MIN_SUCCESSES),
					eq(tediMuscleMemory.failureCount, 0),
				),
			)!,
		);
	}
	return db
		.select()
		.from(tediMuscleMemory)
		.where(and(...conditions))
		.orderBy(
			desc(tediMuscleMemory.usageCount),
			desc(tediMuscleMemory.createdAt),
		)
		.limit(options?.limit ?? 50);
}

/** Org-scoped single-entry read; returns undefined for foreign-org ids. */
export async function getMuscleMemoryById(
	db: DbClient,
	id: string,
	orgId: string,
): Promise<TediMuscleMemoryItem | undefined> {
	const tediMuscleMemory = coreTable(db, d1MuscleMemory);
	const rows = await db
		.select()
		.from(tediMuscleMemory)
		.where(
			and(
				eq(tediMuscleMemory.id, id),
				eq(tediMuscleMemory.organizationId, orgId),
			),
		)
		.limit(1);
	return rows[0];
}

/**
 * Increment a muscle entry's usage counters. The WHERE is org-scoped so a
 * foreign-org id is a guaranteed no-op (returns undefined, writes nothing) —
 * handler-layer scoping is the first gate, this is the backstop.
 */
export async function recordMuscleUsage(
	db: DbClient,
	id: string,
	success: boolean,
	organizationId: string,
): Promise<TediMuscleMemoryItem | undefined> {
	const tediMuscleMemory = coreTable(db, d1MuscleMemory);
	const now = new Date().toISOString();
	const [updated] = await db
		.update(tediMuscleMemory)
		.set({
			usageCount: sql`${tediMuscleMemory.usageCount} + 1`,
			successCount: success
				? sql`${tediMuscleMemory.successCount} + 1`
				: tediMuscleMemory.successCount,
			failureCount: success
				? tediMuscleMemory.failureCount
				: sql`${tediMuscleMemory.failureCount} + 1`,
			lastUsedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				eq(tediMuscleMemory.id, id),
				eq(tediMuscleMemory.organizationId, organizationId),
			),
		)
		.returning();
	return updated;
}

export async function upsertMuscleMemory(
	db: DbClient,
	item: NewTediMuscleMemoryItem,
): Promise<TediMuscleMemoryItem> {
	const tediMuscleMemory = coreTable(db, d1MuscleMemory);
	const { id = crypto.randomUUID(), organizationId, ...updates } = item;
	const [entry] = await db
		.insert(tediMuscleMemory)
		.values({ ...updates, organizationId, id })
		.onConflictDoUpdate({
			target: [tediMuscleMemory.tediId, tediMuscleMemory.name],
			set: {
				...updates,
				version: sql`${tediMuscleMemory.version} + 1`,
				updatedAt: new Date().toISOString(),
			},
			setWhere: eq(tediMuscleMemory.organizationId, organizationId),
		})
		.returning();
	if (!entry) throw new Error("Muscle memory belongs to another organization");
	return entry;
}
