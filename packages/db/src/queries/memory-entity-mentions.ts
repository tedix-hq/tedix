import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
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
import { memoryFacts as memoryFactsTable } from "../schema/memory-graph";
import {
	MemoryEntityGovernanceError,
	normalizeMemoryEntitySurface,
	stableJson,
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

export function sameImmutableMention(
	existing: MemoryEntityMention,
	input: {
		id: string;
		organizationId: string;
		occurrenceKey: string;
		sourceFactId?: string | null;
		sourceUri?: string | null;
		sourceContentHash?: string | null;
		sourceSessionId?: string | null;
		sourceRunId?: string | null;
		surfaceForm: string;
		normalizedForm?: string;
		proposedType: MemoryEntityType;
		charStart?: number | null;
		charEnd?: number | null;
		extractor: string;
		extractorVersion: string;
		modelId?: string | null;
		harnessVersionId?: string | null;
		confidence: number;
		evidence?: Record<string, JsonValue>;
		createdAt: string;
	},
): boolean {
	return (
		existing.id === input.id &&
		existing.organizationId === input.organizationId &&
		existing.occurrenceKey === input.occurrenceKey &&
		existing.sourceFactId === (input.sourceFactId ?? null) &&
		existing.sourceUri === (input.sourceUri ?? null) &&
		existing.sourceContentHash === (input.sourceContentHash ?? null) &&
		existing.sourceSessionId === (input.sourceSessionId ?? null) &&
		existing.sourceRunId === (input.sourceRunId ?? null) &&
		existing.surfaceForm === input.surfaceForm &&
		existing.normalizedForm ===
			(input.normalizedForm ??
				normalizeMemoryEntitySurface(input.surfaceForm)) &&
		existing.proposedType === input.proposedType &&
		existing.charStart === (input.charStart ?? null) &&
		existing.charEnd === (input.charEnd ?? null) &&
		existing.extractor === input.extractor &&
		existing.extractorVersion === input.extractorVersion &&
		existing.modelId === (input.modelId ?? null) &&
		existing.harnessVersionId === (input.harnessVersionId ?? null) &&
		existing.confidence === input.confidence &&
		stableJson(existing.evidence) === stableJson(input.evidence ?? {})
	);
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

/**
 * Idempotent insert-only ingestion. The database triggers exported by the
 * schema reject UPDATE and DELETE even when a caller bypasses this module.
 */
export async function recordMemoryEntityMention(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		occurrenceKey: string;
		sourceFactId?: string | null;
		sourceUri?: string | null;
		sourceContentHash?: string | null;
		sourceSessionId?: string | null;
		sourceRunId?: string | null;
		surfaceForm: string;
		normalizedForm?: string;
		proposedType: MemoryEntityType;
		charStart?: number | null;
		charEnd?: number | null;
		extractor: string;
		extractorVersion: string;
		modelId?: string | null;
		harnessVersionId?: string | null;
		confidence: number;
		evidence?: Record<string, JsonValue>;
		createdAt: string;
	} & TenantScope,
): Promise<MemoryEntityMention> {
	const memoryEntityMentions = coreTable(db, memoryEntityMentionsTable);
	const memoryEntityResolutionHeads = coreTable(
		db,
		memoryEntityResolutionHeadsTable,
	);
	const memoryFacts = coreTable(db, memoryFactsTable);
	input = { ...input, ...normalizeTenantScope(input) };
	if (input.sourceFactId) {
		const [sourceFact] = await db
			.select({ id: memoryFacts.id })
			.from(memoryFacts)
			.where(
				and(
					eq(memoryFacts.id, input.sourceFactId),
					eq(memoryFacts.organizationId, input.organizationId),
				),
			)
			.limit(1);
		if (!sourceFact) {
			throw new MemoryEntityGovernanceError(
				"source_fact_not_found",
				"Source fact does not exist in this organization",
			);
		}
	}

	const existing = await getMentionByOccurrence(db, input, input.occurrenceKey);
	if (existing) {
		if (!sameImmutableMention(existing, input)) {
			throw new MemoryEntityGovernanceError(
				"immutable_mention_conflict",
				"Occurrence key already identifies different immutable evidence",
			);
		}
		await db
			.insert(memoryEntityResolutionHeads)
			.values({
				mentionId: existing.id,
				organizationId: existing.organizationId,
				version: 0,
				updatedAt: existing.createdAt,
			})
			.onConflictDoNothing();
		return existing;
	}

	const normalizedForm =
		input.normalizedForm ?? normalizeMemoryEntitySurface(input.surfaceForm);
	try {
		const [mentions] = await db.batch([
			db
				.insert(memoryEntityMentions)
				.values({
					...input,
					normalizedForm,
					sourceFactId: input.sourceFactId ?? null,
					sourceUri: input.sourceUri ?? null,
					sourceContentHash: input.sourceContentHash ?? null,
					sourceSessionId: input.sourceSessionId ?? null,
					sourceRunId: input.sourceRunId ?? null,
					charStart: input.charStart ?? null,
					charEnd: input.charEnd ?? null,
					modelId: input.modelId ?? null,
					harnessVersionId: input.harnessVersionId ?? null,
					evidence: input.evidence ?? {},
				})
				.returning(),
			db
				.insert(memoryEntityResolutionHeads)
				.values({
					mentionId: input.id,
					organizationId: input.organizationId,
					version: 0,
					updatedAt: input.createdAt,
				})
				.returning(),
		]);
		const mention = mentions[0];
		if (!mention) throw new Error("Mention insert returned no row");
		return mention;
	} catch (error) {
		const raced = await getMentionByOccurrence(db, input, input.occurrenceKey);
		if (raced && sameImmutableMention(raced, input)) return raced;
		if (raced) {
			throw new MemoryEntityGovernanceError(
				"immutable_mention_conflict",
				"Occurrence key was concurrently bound to different evidence",
			);
		}
		throw error;
	}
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
