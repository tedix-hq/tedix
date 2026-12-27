import { memoryFacts } from "../../schema-pg/core";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

import { refreshConsolidatedForFact } from "./consolidation";
import { filterConsolidatedEvidence } from "./consolidation-evidence";

import type {
	MemoryFactType,
	MemoryFeedbackSignal,
} from "@tedix/api-contract/constants/enums";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	isNull,
	notExists,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonParameter } from "../../core-store/pg-sql";

import type {
	FactVisibility,
	MemoryScope,
} from "../../schema/memory-fact-policy";
import { type MemoryFact, type NewMemoryFact } from "../../schema/memory-facts";
import { batchNonEmpty } from "../../utils/batch";
import {
	recordOwnerInstructionEdges,
	recordOwnerInstructionEdgesForFacts,
} from "../decision-graph-writers/owner-instructions";
import {
	assertBulkFactAdmission,
	type BulkFactAdmissionOptions,
} from "./bulk-fact-admission";
import {
	FactChangeBudgetExceeded,
	type FactChangeRecorder,
} from "./fact-change-recorder";

export type FactType = MemoryFactType;

export async function findFactBySourceHash(
	db: DbClient,
	tenantScope: TenantScope,
	sourceHash: string,
	ownership?: {
		tediId: string | null;
		memoryScope: MemoryScope;
		visibility: FactVisibility;
	},
): Promise<MemoryFact | undefined> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	// Seek the hash through idx_memory_facts_org_source_hash. The unary plus
	// keeps `archived_at` and the ordering away from the live-fact index, which
	// offers both and would walk every live fact of the organization again.
	// The ordering names the fact that walk reached first, so the same one of
	// several facts with one hash is returned as before.
	const [fact] = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, orgId),
				eq(memoryFacts.sourceHash, sourceHash),
				ownership &&
					and(
						ownership.tediId === null
							? isNull(memoryFacts.tediId)
							: eq(memoryFacts.tediId, ownership.tediId),
						eq(memoryFacts.memoryScope, ownership.memoryScope),
						eq(memoryFacts.visibility, ownership.visibility),
					),
				isNull(memoryFacts.archivedAt),
			),
		)
		.orderBy(
			sql`${memoryFacts.validTo} ASC NULLS FIRST`,
			asc(memoryFacts.confidence),
			sql`${memoryFacts.lastAccessedAt} ASC NULLS FIRST`,
			asc(memoryFacts.createdAt),
			asc(memoryFacts.id),
		)
		.limit(1);
	return fact;
}

export async function findCurrentFactsByTopicKey(
	db: DbClient,
	tenantScope: TenantScope,
	topicKey: string,
	/** `tediId` keeps only facts that tedi owns; null keeps facts without one. */
	options?: { memoryScope?: MemoryScope; tediId?: string | null },
): Promise<MemoryFact[]> {
	const { organizationId: orgId } = normalizeTenantScope(tenantScope);
	const conditions = [
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.topicKey, topicKey),
		isNull(memoryFacts.archivedAt),
		isNull(memoryFacts.validTo),
	];
	if (options?.memoryScope) {
		conditions.push(eq(memoryFacts.memoryScope, options.memoryScope));
	}
	if (options?.tediId !== undefined) {
		conditions.push(
			options.tediId === null
				? isNull(memoryFacts.tediId)
				: eq(memoryFacts.tediId, options.tediId),
		);
	}
	return db
		.select()
		.from(memoryFacts)
		.where(and(...conditions))
		.orderBy(desc(memoryFacts.createdAt));
}

export async function createFact(
	db: DbClient,
	fact: NewMemoryFact & TenantScope,
	recordChange?: FactChangeRecorder,
): Promise<MemoryFact> {
	const scope = normalizeTenantScope(fact);
	fact = { ...fact, ...scope };
	if (
		recordChange?.reserve &&
		(await recordChange.reserve(scope.organizationId, 1)) === 0
	) {
		throw new FactChangeBudgetExceeded(scope.organizationId);
	}
	const [created] = await db.insert(memoryFacts).values(fact).returning();
	if (!created) throw new Error(`Failed to create fact: ${fact.id}`);
	await recordOwnerInstructionEdges(db, created);
	await recordChange?.(created);
	return created;
}

/**
 * Create a fact unless another current one already has its source hash; null
 * when one does. `replacedIds` are the facts this one takes the place of, which
 * may hold the same words. The check and the insert share one transaction and
 * a lock on the hash, so of two overlapping runs only the first saves.
 */
export async function createFactOnce(
	db: DbClient,
	fact: NewMemoryFact & TenantScope & { sourceHash: string },
	replacedIds: string[],
	recordChange?: FactChangeRecorder,
): Promise<MemoryFact | null> {
	const { organizationId } = normalizeTenantScope(fact);
	if (
		recordChange?.reserve &&
		(await recordChange.reserve(organizationId, 1)) === 0
	) {
		throw new FactChangeBudgetExceeded(organizationId);
	}
	const row: NewMemoryFact = { ...fact, organizationId };
	// INSERT…SELECT needs typed values; columns left out keep their defaults.
	const values = Object.fromEntries(
		Object.entries(getColumns(memoryFacts)).flatMap(([key, column]) => {
			const value = row[key as keyof NewMemoryFact];
			if (value === undefined) return [];
			const typed =
				key === "metadata" && value !== null
					? jsonParameter(value)
					: sql`${value}::${sql.raw(column.getSQLType())}`;
			return [[key, typed.as(column.name)]];
		}),
	);
	const sameWords = db
		.select({ id: memoryFacts.id })
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.sourceHash, fact.sourceHash),
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
				sql`${memoryFacts.id} <> ALL(${sql.param(replacedIds)}::text[])`,
			),
		);
	const lockKey = JSON.stringify([
		"memory-fact-source-hash",
		organizationId,
		fact.sourceHash,
	]);
	// Lock in a statement of its own: the insert then takes its READ COMMITTED
	// snapshot after the other run has committed.
	const [, inserted] = await db.batch([
		db
			.select({
				lock: sql`pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.as(
					"fact_lock",
				),
			})
			.from(sql`(select 1) as fact_lock_scope`),
		db
			.insert(memoryFacts)
			.select(
				db
					.select(values as never)
					.from(sql`(select 1) as new_fact`)
					.where(notExists(sameWords)) as never,
			)
			.returning(),
	]);
	const [created] = inserted;
	if (!created) return null;
	await recordOwnerInstructionEdges(db, created);
	await recordChange?.(created);
	return created;
}

/**
 * Inserts a batch under the bulk admission ceiling. Bulk paths with their
 * own insert logic must call the same guard before writing.
 */
export async function createFacts(
	db: DbClient,
	tenantScope: TenantScope,
	facts: NewMemoryFact[],
	options?: BulkFactAdmissionOptions,
): Promise<MemoryFact[]> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	assertBulkFactAdmission(facts.length, options);
	if (facts.some((fact) => fact.organizationId !== organizationId)) {
		throw new Error("Memory facts must belong to the tenant scope");
	}
	if (facts.length === 0) return [];
	const created = await db.insert(memoryFacts).values(facts).returning();
	if (created.length !== facts.length) {
		throw new Error(
			`Failed to create facts: expected ${facts.length}, inserted ${created.length}`,
		);
	}
	await recordOwnerInstructionEdgesForFacts(db, organizationId, created);
	return created;
}

export async function getFactById(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
): Promise<MemoryFact | undefined> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	return db.query.memoryFacts.findFirst({
		where: { id: factId, organizationId },
	});
}

export async function getFactsByIds(
	db: DbClient,
	tenantScope: TenantScope,
	factIds: string[],
	options?: { includeGraphAnchors?: boolean },
): Promise<MemoryFact[]> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (factIds.length === 0) return [];
	const facts = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				sql`${memoryFacts.id} = ANY(${sql.param(factIds)}::text[])`,
				isNull(memoryFacts.archivedAt),
				isNull(memoryFacts.validTo),
				options?.includeGraphAnchors
					? undefined
					: sql`${memoryFacts.memoryScope} IS DISTINCT FROM 'graph' AND ${memoryFacts.usePolicy} IS DISTINCT FROM 'do_not_inject_automatically'`,
			),
		);
	if (options?.includeGraphAnchors) return facts;
	return filterConsolidatedEvidence(db, tenantScope, facts, false);
}

export async function updateFact(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	updates: Partial<NewMemoryFact>,
	recordChange?: FactChangeRecorder,
): Promise<boolean> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (
		updates.organizationId !== undefined &&
		updates.organizationId !== organizationId
	) {
		throw new Error("Memory fact organization cannot change");
	}
	if (
		recordChange?.reserve &&
		(await recordChange.reserve(organizationId, 1)) === 0
	) {
		return false;
	}
	const mutation = db
		.update(memoryFacts)
		.set({ ...updates, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
			),
		);
	const changed = recordChange
		? await mutation.returning()
		: (await mutation, []);
	if (
		updates.content !== undefined ||
		updates.validTo !== undefined ||
		updates.archivedAt !== undefined ||
		updates.reviewStatus !== undefined ||
		updates.metadata !== undefined ||
		updates.visibility !== undefined ||
		updates.tediId !== undefined ||
		updates.memoryScope !== undefined ||
		updates.topicKey !== undefined ||
		updates.status !== undefined
	) {
		const fact = await getFactById(db, tenantScope, factId);
		if (fact) {
			await recordOwnerInstructionEdges(db, fact);
			await refreshConsolidatedForFact(db, tenantScope, factId);
		}
	}
	for (const fact of changed) await recordChange?.(fact);
	return recordChange ? changed.length > 0 : true;
}

export async function recordFactAccess(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
): Promise<void> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	await db
		.update(memoryFacts)
		.set({
			lastAccessedAt: new Date().toISOString(),
			accessCount: sql`${memoryFacts.accessCount} + 1`,
		})
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
			),
		);
}

/**
 * Record that a fact has been verified (re-confirmed as still true).
 * Distinct from access — verification means the content was confirmed, not just retrieved.
 */
export async function recordFactVerification(
	db: DbClient,
	tenantScope: TenantScope,
	factId: string,
	boostFactor: number = 1.1,
): Promise<void> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	await db
		.update(memoryFacts)
		.set({
			lastVerifiedAt: new Date().toISOString(),
			confidence: sql`LEAST(1.0, ${memoryFacts.confidence} * ${boostFactor})`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				eq(memoryFacts.id, factId),
			),
		);
}

/**
 * Record usage feedback for retrieved facts.
 * Adjusts usageCount and confidence based on signal type.
 */
export async function recordFactUsage(
	db: DbClient,
	tenantScope: TenantScope,
	factIds: string[],
	signal: MemoryFeedbackSignal,
): Promise<number> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (factIds.length === 0) return 0;

	// "not_used" means retrieved but not used — no DB mutation needed
	if (signal === "not_used") return factIds.length;

	const now = new Date().toISOString();
	// Repeated IDs retain the former batch's repeated reinforcement/penalty.
	const counts = new Map<string, number>();
	for (const id of factIds) counts.set(id, (counts.get(id) ?? 0) + 1);
	const groups = new Map<number, string[]>();
	for (const [id, count] of counts) {
		const ids = groups.get(count) ?? [];
		ids.push(id);
		groups.set(count, ids);
	}
	const factor = { used: 1.02, outdated: 0.9, wrong: 0.85, failed: 0.95 }[
		signal
	];
	const clamp = signal === "used" ? sql`LEAST` : sql`GREATEST`;
	const queries = [...groups].map(([count, ids]) =>
		db
			.update(memoryFacts)
			.set({
				usageCount:
					signal === "used"
						? sql`${memoryFacts.usageCount} + ${count}`
						: undefined,
				confidence: sql`${clamp}(${signal === "used" ? 1.0 : 0.1}, ${memoryFacts.confidence} * ${factor ** count})`,
				updatedAt: now,
			})
			.where(
				and(
					eq(memoryFacts.organizationId, organizationId),
					sql`${memoryFacts.id} = ANY(${sql.param(ids)}::text[])`,
				),
			),
	);
	await db.batch(batchNonEmpty(queries));
	return factIds.length;
}
