import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { and, desc, eq, gte, lt, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type MemoryEntity,
	type MemoryEntityMention,
	type MemoryEntityResolutionDecision,
	memoryEntities as memoryEntitiesTable,
	memoryEntityMentions as memoryEntityMentionsTable,
	memoryEntityResolutionDecisions as memoryEntityResolutionDecisionsTable,
} from "../schema/memory-entities";
import { memoryFacts as memoryFactsTable } from "../schema/memory-graph";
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
	const decisionsTable = coreTable(db, memoryEntityResolutionDecisionsTable);
	const memoryEntityMentions = coreTable(db, memoryEntityMentionsTable);
	const memoryEntities = coreTable(db, memoryEntitiesTable);
	input = { ...input, ...normalizeTenantScope(input) };
	const limit = clampPageLimit(input.limit);
	const rows = await db
		.select()
		.from(decisionsTable)
		.where(
			and(
				eq(decisionsTable.organizationId, input.organizationId),
				input.mergeHistoryEntityId
					? and(
							eq(decisionsTable.operation, "merge_entities"),
							or(
								eq(decisionsTable.sourceEntityId, input.mergeHistoryEntityId),
								eq(decisionsTable.targetEntityId, input.mergeHistoryEntityId),
							),
						)
					: eq(decisionsTable.status, "proposed"),
				input.before
					? or(
							lt(decisionsTable.proposedAt, input.before.at),
							and(
								eq(decisionsTable.proposedAt, input.before.at),
								lt(decisionsTable.id, input.before.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(decisionsTable.proposedAt), desc(decisionsTable.id))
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
						anyIds(db, memoryEntityMentions.id, mentionIds),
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
						anyIds(db, memoryEntities.id, entityIds),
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
	const memoryEntityResolutionDecisions = coreTable(
		db,
		memoryEntityResolutionDecisionsTable,
	);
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
	const memoryEntityMentions = coreTable(db, memoryEntityMentionsTable);
	const memoryFacts = coreTable(db, memoryFactsTable);
	input = { ...input, ...normalizeTenantScope(input) };
	const candidates = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, input.organizationId),
				gte(memoryFacts.updatedAt, input.since),
			),
		)
		.orderBy(desc(memoryFacts.updatedAt))
		.limit(50);
	if (!candidates.length) return [];
	const mentions = await db
		.select({ factId: memoryEntityMentions.sourceFactId })
		.from(memoryEntityMentions)
		.where(
			and(
				eq(memoryEntityMentions.organizationId, input.organizationId),
				eq(memoryEntityMentions.proposedType, "person"),
				// bound-params: candidates comes from the indexed LIMIT 50 above.
				anyIds(
					db,
					memoryEntityMentions.sourceFactId,
					candidates.map((fact) => fact.id),
				),
			),
		)
		.limit(200);
	const ids = new Set(mentions.map((mention) => mention.factId));
	return candidates.filter((fact) => ids.has(fact.id));
}
