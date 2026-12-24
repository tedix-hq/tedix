import { sqliteOnlyIndexHint } from "../../core-store/dialect";
import { normalizeTenantScope, type TenantScope } from "../../tenant-scope";

import { refreshConsolidatedForFact } from "./consolidation";

import type { MemoryFactType } from "@tedix/api-contract/constants/enums";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";

import type {
	FactVisibility,
	MemoryScope,
} from "../../schema/memory-fact-policy";
import {
	type MemoryFact,
	memoryFacts,
	type NewMemoryFact,
} from "../../schema/memory-facts";
import { recordOwnerInstructionEdges } from "../decision-graph-writers/owner-instructions";
import {
	FactChangeBudgetExceeded,
	type FactChangeRecorder,
} from "../memory-graph/fact-change-recorder";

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
				sql`${sqliteOnlyIndexHint(memoryFacts.archivedAt)} IS NULL`,
			),
		)
		.orderBy(
			sql`${sqliteOnlyIndexHint(memoryFacts.validTo)}`,
			asc(memoryFacts.confidence),
			sql`${memoryFacts.lastAccessedAt} ASC NULLS FIRST`,
			asc(memoryFacts.createdAt),
			sql`${memoryFacts}.rowid`,
		)
		.limit(1);
	return fact;
}

export async function findCurrentFactsByTopicKey(
	db: DbClient,
	tenantScope: TenantScope,
	topicKey: string,
	options?: { memoryScope?: MemoryScope },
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
