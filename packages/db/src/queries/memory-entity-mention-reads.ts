import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type MemoryEntity,
	type MemoryEntityMention,
	type MemoryEntityResolution,
	type MemoryEntityType,
	memoryEntities as memoryEntitiesTable,
	memoryEntityAliases as memoryEntityAliasesTable,
	memoryEntityMentions as memoryEntityMentionsTable,
	memoryEntityResolutionHeads as memoryEntityResolutionHeadsTable,
} from "../schema/memory-entities";
import {
	MemoryEntityGovernanceError,
	normalizeMemoryEntitySurface,
} from "./memory-entities";

export interface MemoryEntityCandidate {
	entity: MemoryEntity;
	matchedBy: "canonical" | "alias";
	aliasId: string | null;
}

/**
 * Exact, normalized candidate lookup only. Fuzzy/semantic candidate generation
 * belongs in the retrieval layer; this bounded read is the deterministic
 * canonical-name and confirmed-alias fence used by resolution tooling.
 */
export async function listMemoryEntityCandidates(
	db: DbClient,
	input: {
		organizationId: string;
		surface: string;
		entityType?: MemoryEntityType;
		limit?: number;
	} & TenantScope,
): Promise<MemoryEntityCandidate[]> {
	const memoryEntities = coreTable(db, memoryEntitiesTable);
	const memoryEntityAliases = coreTable(db, memoryEntityAliasesTable);
	input = { ...input, ...normalizeTenantScope(input) };
	const normalized = normalizeMemoryEntitySurface(input.surface);
	const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 25)));
	const entityTypeCondition = input.entityType
		? eq(memoryEntities.entityType, input.entityType)
		: sql`1 = 1`;
	const canonical = await db
		.select({ entity: memoryEntities })
		.from(memoryEntities)
		.where(
			and(
				eq(memoryEntities.organizationId, input.organizationId),
				eq(memoryEntities.status, "active"),
				eq(memoryEntities.normalizedName, normalized),
				entityTypeCondition,
			),
		)
		.limit(limit);
	const aliases = await db
		.select({
			aliasId: memoryEntityAliases.id,
			entityId: memoryEntityAliases.entityId,
		})
		.from(memoryEntityAliases)
		.where(
			and(
				eq(memoryEntityAliases.organizationId, input.organizationId),
				eq(memoryEntityAliases.normalizedForm, normalized),
				eq(memoryEntityAliases.reviewStatus, "confirmed"),
				isNull(memoryEntityAliases.validTo),
			),
		)
		.limit(limit);

	const candidates = new Map<string, MemoryEntityCandidate>();
	for (const row of canonical) {
		candidates.set(row.entity.id, {
			entity: row.entity,
			matchedBy: "canonical",
			aliasId: null,
		});
	}
	const aliasByEntityId = new Map(
		aliases.map((row) => [row.entityId, row.aliasId]),
	);
	const aliasEntityIds = [...aliasByEntityId.keys()].filter(
		(entityId) => !candidates.has(entityId),
	);
	if (aliasEntityIds.length > 0) {
		const aliasEntities = await db
			.select()
			.from(memoryEntities)
			.where(
				and(
					eq(memoryEntities.organizationId, input.organizationId),
					anyIds(db, memoryEntities.id, aliasEntityIds),
					eq(memoryEntities.status, "active"),
					entityTypeCondition,
				),
			)
			.limit(limit);
		for (const entity of aliasEntities) {
			candidates.set(entity.id, {
				entity,
				matchedBy: "alias",
				aliasId: aliasByEntityId.get(entity.id) ?? null,
			});
		}
	}
	return [...candidates.values()].slice(0, limit);
}

export async function getMentionByOccurrence(
	db: DbClient,
	tenantScope: TenantScope,
	occurrenceKey: string,
): Promise<MemoryEntityMention | null> {
	const memoryEntityMentions = coreTable(db, memoryEntityMentionsTable);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const [row] = await db
		.select()
		.from(memoryEntityMentions)
		.where(
			and(
				eq(memoryEntityMentions.organizationId, organizationId),
				eq(memoryEntityMentions.occurrenceKey, occurrenceKey),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function getMentionAndHead(
	db: DbClient,
	tenantScope: TenantScope,
	mentionId: string,
) {
	const memoryEntityMentions = coreTable(db, memoryEntityMentionsTable);
	const memoryEntityResolutionHeads = coreTable(
		db,
		memoryEntityResolutionHeadsTable,
	);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const [mention] = await db
		.select()
		.from(memoryEntityMentions)
		.where(
			and(
				eq(memoryEntityMentions.organizationId, organizationId),
				eq(memoryEntityMentions.id, mentionId),
			),
		)
		.limit(1);
	const [head] = await db
		.select()
		.from(memoryEntityResolutionHeads)
		.where(
			and(
				eq(memoryEntityResolutionHeads.organizationId, organizationId),
				eq(memoryEntityResolutionHeads.mentionId, mentionId),
			),
		)
		.limit(1);
	if (!mention || !head) {
		throw new MemoryEntityGovernanceError(
			"mention_not_found",
			"Mention or its resolution head was not found",
		);
	}
	return { mention, head };
}

export async function getMemoryEntityMentionState(
	db: DbClient,
	input: { organizationId: string; mentionId: string } & TenantScope,
): Promise<{
	mention: MemoryEntityMention;
	head: typeof memoryEntityResolutionHeadsTable.$inferSelect;
	currentResolution: MemoryEntityResolution | null;
} | null> {
	input = { ...input, ...normalizeTenantScope(input) };
	let row: Awaited<ReturnType<typeof getMentionAndHead>>;
	try {
		row = await getMentionAndHead(db, input, input.mentionId);
	} catch (error) {
		if (
			error instanceof MemoryEntityGovernanceError &&
			error.reason === "mention_not_found"
		) {
			return null;
		}
		throw error;
	}
	// Proposal writes also use getMentionAndHead. Load the resolution query
	// here so mention ingestion does not load the proposal code.
	const { getResolutionById } = await import("./memory-entity-resolution");
	return {
		...row,
		currentResolution: await getResolutionById(
			db,
			input,
			row.head.currentResolutionId,
		),
	};
}
