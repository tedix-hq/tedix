import { implement } from "@orpc/server";
import { memoryEntitiesContract } from "@tedix/api-contract/contracts/memory-entities";
import { toJsonRecord } from "@tedix/db/utils/json";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	decodeCursor,
	encodeCursor,
	requireMemoryEntityActor,
	requireMemoryEntityGovernor,
	rethrowMemoryEntityError,
} from "./memory-entity-helpers";

export {
	hasMemoryEntityGovernanceAuthority,
	resolveMemoryEntityActor,
} from "./memory-entity-helpers";

const memoryEntitiesOs = implement(
	memoryEntitiesContract,
).$context<BaseContext>();
const authed = memoryEntitiesOs.use(withAuth);

const listEntities = authed.listEntities
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const { listMemoryEntities } =
			await import("@tedix/db/queries/memory-entities");
		const page = await listMemoryEntities(context.db, {
			organizationId: requireOrgId(context),
			query: input.query,
			entityType: input.entityType,
			status: input.status,
			limit: input.limit,
			afterId: input.cursor,
		});
		return { entities: page.entities, nextCursor: page.nextAfterId };
	});

const getEntity = authed.getEntity
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const { getMemoryEntity } =
			await import("@tedix/db/queries/memory-entities");
		const entity = await getMemoryEntity(context.db, {
			organizationId: requireOrgId(context),
			entityId: input.entityId,
		});
		if (!entity) {
			throw createError(ErrorCodes.NOT_FOUND, "Entity was not found");
		}
		return entity;
	});

const createEntity = authed.createEntity
	.use(AUTHZ.memoryWrite)
	.handler(async ({ input, context }) => {
		requireMemoryEntityGovernor(context);
		try {
			const { createMemoryEntity } =
				await import("@tedix/db/queries/memory-entities");
			return await createMemoryEntity(context.db, {
				id: input.entityId ?? crypto.randomUUID(),
				organizationId: requireOrgId(context),
				entityType: input.entityType,
				displayName: input.displayName,
				normalizedName: input.normalizedName,
				now: new Date().toISOString(),
			});
		} catch (error) {
			rethrowMemoryEntityError(error);
		}
	});

const recordMention = authed.recordMention
	.use(AUTHZ.memoryWrite)
	.handler(async ({ input, context }) => {
		requireMemoryEntityActor(context);
		try {
			const { recordMemoryEntityMention } =
				await import("@tedix/db/queries/memory-entity-mentions");
			return await recordMemoryEntityMention(context.db, {
				id: input.mentionId,
				organizationId: requireOrgId(context),
				occurrenceKey: input.occurrenceKey,
				sourceFactId: input.sourceFactId,
				sourceUri: input.sourceUri,
				sourceContentHash: input.sourceContentHash,
				sourceSessionId: input.sourceSessionId,
				sourceRunId: input.sourceRunId,
				surfaceForm: input.surfaceForm,
				normalizedForm: input.normalizedForm,
				proposedType: input.proposedType,
				charStart: input.charStart,
				charEnd: input.charEnd,
				extractor: input.extractor,
				extractorVersion: input.extractorVersion,
				modelId: input.modelId,
				harnessVersionId: input.harnessVersionId,
				confidence: input.confidence,
				evidence:
					input.evidence === undefined
						? undefined
						: toJsonRecord(input.evidence),
				createdAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowMemoryEntityError(error);
		}
	});

const listCandidates = authed.listCandidates
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const { listMemoryEntityCandidates } =
			await import("@tedix/db/queries/memory-entity-mention-reads");
		return {
			candidates: await listMemoryEntityCandidates(context.db, {
				organizationId: requireOrgId(context),
				surface: input.surface,
				entityType: input.entityType,
				limit: input.limit,
			}),
		};
	});

const proposeResolution = authed.proposeResolution
	.use(AUTHZ.memoryWrite)
	.handler(async ({ input, context }) => {
		const actor = requireMemoryEntityActor(context);
		try {
			const { proposeMemoryEntityResolution } =
				await import("@tedix/db/queries/memory-entity-resolution");
			return await proposeMemoryEntityResolution(context.db, {
				id: input.decisionId,
				organizationId: requireOrgId(context),
				clientProposalKey: input.clientProposalKey,
				...("sourceEntityId" in input
					? { sourceEntityId: input.sourceEntityId }
					: { mentionId: input.mentionId }),
				targetEntityId: input.targetEntityId,
				confidence: input.confidence,
				rationale: input.rationale,
				evidence:
					input.evidence === undefined
						? undefined
						: toJsonRecord(input.evidence),
				proposedBy: actor,
				sourceRunId: input.sourceRunId,
				proposedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowMemoryEntityError(error);
		}
	});

const proposeResolutionRollback = authed.proposeResolutionRollback
	.use(AUTHZ.memoryWrite)
	.handler(async ({ input, context }) => {
		const actor = requireMemoryEntityActor(context);
		try {
			const { proposeMemoryEntityResolutionRollback } =
				await import("@tedix/db/queries/memory-entity-resolution");
			return await proposeMemoryEntityResolutionRollback(context.db, {
				id: input.decisionId,
				organizationId: requireOrgId(context),
				clientProposalKey: input.clientProposalKey,
				rollbackOfDecisionId: input.rollbackOfDecisionId,
				rationale: input.rationale,
				evidence:
					input.evidence === undefined
						? undefined
						: toJsonRecord(input.evidence),
				proposedBy: actor,
				sourceRunId: input.sourceRunId,
				proposedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowMemoryEntityError(error);
		}
	});

const listResolutionProposals = authed.listResolutionProposals
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		// The review queue is for the same governors who may decide it.
		requireMemoryEntityGovernor(context);
		const { listMemoryEntityResolutionProposals } =
			await import("@tedix/db/queries/memory-entity-resolution-reads");
		const page = await listMemoryEntityResolutionProposals(context.db, {
			organizationId: requireOrgId(context),
			limit: input.limit,
			before: decodeCursor(input.cursor),
		});
		return {
			proposals: page.proposals,
			nextCursor: encodeCursor(page.next),
		};
	});

const reviewResolution = authed.reviewResolution
	.use(AUTHZ.memoryWrite)
	.handler(async ({ input, context }) => {
		const reviewer = requireMemoryEntityGovernor(context);
		if (input.outcome === "accept" && !input.resolutionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"resolutionId is required when accepting",
			);
		}
		try {
			const { reviewMemoryEntityResolutionProposal } =
				await import("@tedix/db/queries/memory-entity-resolution");
			return await reviewMemoryEntityResolutionProposal(context.db, {
				organizationId: requireOrgId(context),
				decisionId: input.decisionId,
				expectedDecisionVersion: input.expectedDecisionVersion,
				outcome: input.outcome,
				reviewer,
				reviewRationale: input.reviewRationale,
				resolutionId: input.resolutionId,
				reviewedAt: new Date().toISOString(),
			});
		} catch (error) {
			rethrowMemoryEntityError(error);
		}
	});

const listEntityMergeHistory = authed.listEntityMergeHistory
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const { listMemoryEntityResolutionProposals } =
			await import("@tedix/db/queries/memory-entity-resolution-reads");
		const page = await listMemoryEntityResolutionProposals(context.db, {
			organizationId: requireOrgId(context),
			mergeHistoryEntityId: input.entityId,
			limit: input.limit,
			before: decodeCursor(input.cursor),
		});
		return { proposals: page.proposals, nextCursor: encodeCursor(page.next) };
	});

const getMentionResolution = authed.getMentionResolution
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const { getMemoryEntityMentionState } =
			await import("@tedix/db/queries/memory-entity-mention-reads");
		const { listMemoryEntityResolutionDecisions } =
			await import("@tedix/db/queries/memory-entity-resolution-reads");
		const state = await getMemoryEntityMentionState(context.db, {
			organizationId,
			mentionId: input.mentionId,
		});
		if (!state) {
			throw createError(ErrorCodes.NOT_FOUND, "Entity mention was not found");
		}
		return {
			...state,
			history: await listMemoryEntityResolutionDecisions(context.db, {
				organizationId,
				mentionId: input.mentionId,
				limit: input.historyLimit,
			}),
		};
	});

export const memoryEntitiesContractRouter = memoryEntitiesOs.router({
	listEntities,
	getEntity,
	createEntity,
	recordMention,
	listCandidates,
	proposeResolution,
	proposeResolutionRollback,
	listResolutionProposals,
	reviewResolution,
	listEntityMergeHistory,
	getMentionResolution,
});
