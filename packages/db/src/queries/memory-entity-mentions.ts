import { coreTable } from "../core-store/client";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type MemoryEntityMention,
	type MemoryEntityType,
	memoryEntityMentions as memoryEntityMentionsTable,
	memoryEntityResolutionHeads as memoryEntityResolutionHeadsTable,
} from "../schema/memory-entities";
import { memoryFacts as memoryFactsTable } from "../schema/memory-facts";
import {
	MemoryEntityGovernanceError,
	normalizeMemoryEntitySurface,
	stableJson,
} from "./memory-entities";
import * as mentionReads from "./memory-entity-mention-reads";

// Keep the existing query entry point compatible for callers of the read API.
export type MemoryEntityCandidate = mentionReads.MemoryEntityCandidate;

export const listMemoryEntityCandidates: typeof mentionReads.listMemoryEntityCandidates =
	(db, input) => mentionReads.listMemoryEntityCandidates(db, input);

export const getMentionByOccurrence: typeof mentionReads.getMentionByOccurrence =
	(db, tenantScope, occurrenceKey) =>
		mentionReads.getMentionByOccurrence(db, tenantScope, occurrenceKey);

export const getMentionAndHead: typeof mentionReads.getMentionAndHead = (
	db,
	tenantScope,
	mentionId,
) => mentionReads.getMentionAndHead(db, tenantScope, mentionId);

export const getMemoryEntityMentionState: typeof mentionReads.getMemoryEntityMentionState =
	(db, input) => mentionReads.getMemoryEntityMentionState(db, input);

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

	const existing = await mentionReads.getMentionByOccurrence(
		db,
		input,
		input.occurrenceKey,
	);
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
		const raced = await mentionReads.getMentionByOccurrence(
			db,
			input,
			input.occurrenceKey,
		);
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
