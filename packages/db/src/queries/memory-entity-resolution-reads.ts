import {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutionDecisions,
	memoryFacts,
} from "../schema-pg/tables/memory";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { inArray, and, desc, eq, gte, lt, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type {
	MemoryEntity,
	MemoryEntityMention,
	MemoryEntityResolutionDecision,
} from "../schema/memory-entities";
import { readableFactVisibility } from "./memory-graph/fact-search";
import { notWaitingRule } from "./memory-graph/recall-query";
import { clampPageLimit, type MemoryEntityPageCursor } from "./memory-entities";

export interface MemoryEntityResolutionProposal {
	decision: MemoryEntityResolutionDecision;
	mention: MemoryEntityMention | null;
	/** Destination entity; null for a rollback to unresolved. */
	candidateEntity: MemoryEntity | null;
	/** Source of the merge or the mention's current entity. */
	currentEntity: MemoryEntity | null;
}

/**
 * The pending review queue or one entity's merge history, newest first.
 */
export async function listMemoryEntityResolutionProposals(
	db: DbClient,
	input: {
		organizationId: string;
		mergeHistoryEntityId?: string;
		limit?: number;
		before?: MemoryEntityPageCursor;
	} & TenantScope,
): Promise<{
	proposals: MemoryEntityResolutionProposal[];
	next: MemoryEntityPageCursor | null;
}> {
	input = { ...input, ...normalizeTenantScope(input) };
	const limit = clampPageLimit(input.limit);
	const rows = await db
		.select()
		.from(memoryEntityResolutionDecisions)
		.where(
			and(
				eq(
					memoryEntityResolutionDecisions.organizationId,
					input.organizationId,
				),
				input.mergeHistoryEntityId
					? and(
							eq(memoryEntityResolutionDecisions.operation, "merge_entities"),
							or(
								eq(
									memoryEntityResolutionDecisions.sourceEntityId,
									input.mergeHistoryEntityId,
								),
								eq(
									memoryEntityResolutionDecisions.targetEntityId,
									input.mergeHistoryEntityId,
								),
							),
						)
					: eq(memoryEntityResolutionDecisions.status, "proposed"),
				input.before
					? or(
							lt(memoryEntityResolutionDecisions.proposedAt, input.before.at),
							and(
								eq(memoryEntityResolutionDecisions.proposedAt, input.before.at),
								lt(memoryEntityResolutionDecisions.id, input.before.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(
			desc(memoryEntityResolutionDecisions.proposedAt),
			desc(memoryEntityResolutionDecisions.id),
		)
		.limit(limit + 1);
	const decisions = rows.slice(0, limit);
	const mentionIds = [
		...new Set(
			decisions.flatMap((row) => (row.mentionId ? [row.mentionId] : [])),
		),
	];
	const entityIds = [
		...new Set(
			decisions.flatMap((row) =>
				[row.targetEntityId, row.sourceEntityId].filter((id): id is string =>
					Boolean(id),
				),
			),
		),
	];
	// bound-params: both id lists come from the page above (at most 100 rows).
	const mentions = mentionIds.length
		? await db
				.select()
				.from(memoryEntityMentions)
				.where(
					and(
						eq(memoryEntityMentions.organizationId, input.organizationId),
						inArray(memoryEntityMentions.id, mentionIds),
					),
				)
		: [];
	const entities = entityIds.length
		? await db
				.select()
				.from(memoryEntities)
				.where(
					and(
						eq(memoryEntities.organizationId, input.organizationId),
						inArray(memoryEntities.id, entityIds),
					),
				)
		: [];
	const mentionById = new Map(mentions.map((row) => [row.id, row]));
	const entityById = new Map(entities.map((row) => [row.id, row]));
	const last = decisions.at(-1);
	return {
		proposals: decisions.map((decision) => ({
			decision,
			mention: decision.mentionId
				? (mentionById.get(decision.mentionId) ?? null)
				: null,
			candidateEntity: decision.targetEntityId
				? (entityById.get(decision.targetEntityId) ?? null)
				: null,
			currentEntity: decision.sourceEntityId
				? (entityById.get(decision.sourceEntityId) ?? null)
				: null,
		})),
		next:
			rows.length > limit && last ? { at: last.proposedAt, id: last.id } : null,
	};
}

export async function listMemoryEntityResolutionDecisions(
	db: DbClient,
	input: {
		organizationId: string;
		mentionId: string;
		limit?: number;
	} & TenantScope,
): Promise<MemoryEntityResolutionDecision[]> {
	input = { ...input, ...normalizeTenantScope(input) };
	return db
		.select()
		.from(memoryEntityResolutionDecisions)
		.where(
			and(
				eq(
					memoryEntityResolutionDecisions.organizationId,
					input.organizationId,
				),
				eq(memoryEntityResolutionDecisions.mentionId, input.mentionId),
			),
		)
		.orderBy(sql`${memoryEntityResolutionDecisions.proposedAt} ASC`)
		.limit(Math.max(1, Math.min(200, Math.trunc(input.limit ?? 100))));
}

/** Bounded recent-fact pool first, then indexed people-mention lookups. */
export async function listRecentPeopleFacts(
	db: DbClient,
	input: { organizationId: string; since: string } & TenantScope,
) {
	input = { ...input, ...normalizeTenantScope(input) };
	const candidates = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, input.organizationId),
				gte(memoryFacts.updatedAt, input.since),
				notWaitingRule(),
				readableFactVisibility(),
			),
		)
		.orderBy(desc(memoryFacts.updatedAt))
		.limit(50);
	if (!candidates.length) return [];
	const mentions = await db
		.selectDistinct({ factId: memoryEntityMentions.sourceFactId })
		.from(memoryEntityMentions)
		.where(
			and(
				eq(memoryEntityMentions.organizationId, input.organizationId),
				eq(memoryEntityMentions.proposedType, "person"),
				// bound-params: candidates comes from the indexed LIMIT 50 above.
				inArray(
					memoryEntityMentions.sourceFactId,
					candidates.map((fact) => fact.id),
				),
			),
		);
	const ids = new Set(mentions.map((mention) => mention.factId));
	return candidates.filter((fact) => ids.has(fact.id));
}
