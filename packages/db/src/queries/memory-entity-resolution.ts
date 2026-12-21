import { coreTable } from "../core-store/client";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, exists, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type MemoryEntity,
	type MemoryEntityResolution,
	type MemoryEntityResolutionDecision,
	type MemoryEntityResolutionInverse,
	memoryEntities as memoryEntitiesTable,
	memoryEntityResolutionDecisions as memoryEntityResolutionDecisionsTable,
	memoryEntityResolutionHeads as memoryEntityResolutionHeadsTable,
	memoryEntityResolutions as memoryEntityResolutionsTable,
} from "../schema/memory-entities";
import {
	MemoryEntityGovernanceError,
	type MemoryEntityActor,
} from "./memory-entities";
import { getMentionAndHead } from "./memory-entity-mention-reads";

export async function requireActiveEntity(
	db: DbClient,
	tenantScope: TenantScope,
	entityId: string,
): Promise<MemoryEntity> {
	const memoryEntities = coreTable(db, memoryEntitiesTable);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const [entity] = await db
		.select()
		.from(memoryEntities)
		.where(
			and(
				eq(memoryEntities.organizationId, organizationId),
				eq(memoryEntities.id, entityId),
			),
		)
		.limit(1);
	if (!entity) {
		throw new MemoryEntityGovernanceError(
			"entity_not_found",
			"Entity was not found in this organization",
		);
	}
	if (entity.status !== "active") {
		throw new MemoryEntityGovernanceError(
			"entity_inactive",
			`Entity is ${entity.status}`,
		);
	}
	return entity;
}

export async function getResolutionById(
	db: DbClient,
	tenantScope: TenantScope,
	resolutionId: string | null,
): Promise<MemoryEntityResolution | null> {
	const memoryEntityResolutions = coreTable(db, memoryEntityResolutionsTable);
	const { organizationId } = normalizeTenantScope(tenantScope);
	if (!resolutionId) return null;
	const [row] = await db
		.select()
		.from(memoryEntityResolutions)
		.where(
			and(
				eq(memoryEntityResolutions.organizationId, organizationId),
				eq(memoryEntityResolutions.id, resolutionId),
			),
		)
		.limit(1);
	return row ?? null;
}

export function sameProposal(
	existing: MemoryEntityResolutionDecision,
	input: {
		id: string;
		operation: MemoryEntityResolutionDecision["operation"];
		mentionId: string | null;
		targetEntityId: string | null;
		proposedBy: MemoryEntityActor;
		confidence: number;
		rationale: string;
	},
): boolean {
	return (
		existing.id === input.id &&
		existing.operation === input.operation &&
		existing.mentionId === input.mentionId &&
		existing.targetEntityId === input.targetEntityId &&
		existing.proposedByType === input.proposedBy.type &&
		existing.proposedById === input.proposedBy.id &&
		existing.confidence === input.confidence &&
		existing.rationale === input.rationale
	);
}

export async function readExistingProposal(
	db: DbClient,
	tenantScope: TenantScope,
	clientProposalKey: string,
): Promise<MemoryEntityResolutionDecision | null> {
	const memoryEntityResolutionDecisions = coreTable(
		db,
		memoryEntityResolutionDecisionsTable,
	);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const [row] = await db
		.select()
		.from(memoryEntityResolutionDecisions)
		.where(
			and(
				eq(memoryEntityResolutionDecisions.organizationId, organizationId),
				eq(
					memoryEntityResolutionDecisions.clientProposalKey,
					clientProposalKey,
				),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function proposeMemoryEntityResolution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		clientProposalKey: string;
		targetEntityId: string;
		confidence: number;
		rationale: string;
		evidence?: Record<string, JsonValue>;
		proposedBy: MemoryEntityActor;
		sourceRunId?: string | null;
		proposedAt: string;
	} & TenantScope &
		({ mentionId: string } | { sourceEntityId: string }),
): Promise<MemoryEntityResolutionDecision> {
	const memoryEntityResolutionDecisions = coreTable(
		db,
		memoryEntityResolutionDecisionsTable,
	);
	input = { ...input, ...normalizeTenantScope(input) };
	const mentionId = "mentionId" in input ? input.mentionId : null;
	const head = mentionId
		? (await getMentionAndHead(db, input, mentionId)).head
		: null;
	const target = await requireActiveEntity(db, input, input.targetEntityId);
	const source =
		"sourceEntityId" in input
			? await requireActiveEntity(db, input, input.sourceEntityId)
			: null;
	if (
		source &&
		(source.id === target.id || source.entityType !== target.entityType)
	) {
		throw new MemoryEntityGovernanceError(
			"invalid_operation",
			"A merge proposal needs two different active entities of the same type",
		);
	}
	if (head?.currentEntityId === target.id) {
		throw new MemoryEntityGovernanceError(
			"no_state_change",
			"Mention is already resolved to this entity",
		);
	}
	const previous = await getResolutionById(
		db,
		input,
		head?.currentResolutionId ?? null,
	);
	const operation: MemoryEntityResolutionDecision["operation"] = source
		? "merge_entities"
		: head?.currentEntityId
			? "reassign_mention"
			: "link_mention";
	const inverse: MemoryEntityResolutionInverse = {
		entityId: head?.currentEntityId ?? null,
		resolutionId: head?.currentResolutionId ?? null,
		confidence: previous?.confidence ?? null,
	};
	const proposalValues = {
		id: input.id,
		organizationId: input.organizationId,
		clientProposalKey: input.clientProposalKey,
		operation,
		mentionId,
		sourceEntityId: source?.id ?? head?.currentEntityId ?? null,
		targetEntityId: target.id,
		status: "proposed" as const,
		confidence: input.confidence,
		rationale: input.rationale,
		evidence: input.evidence ?? {},
		proposedByType: input.proposedBy.type,
		proposedById: input.proposedBy.id,
		sourceRunId: input.sourceRunId ?? null,
		expectedMentionVersion: head?.version ?? 0,
		expectedHeadDecisionId: head?.lastDecisionId ?? null,
		expectedEntityVersion: target.version,
		version: 0,
		inverse,
		proposedAt: input.proposedAt,
	};
	const [created] = await db
		.insert(memoryEntityResolutionDecisions)
		.values(proposalValues)
		.onConflictDoNothing()
		.returning();
	if (created) return created;

	const existing = await readExistingProposal(
		db,
		input,
		input.clientProposalKey,
	);
	if (
		existing &&
		(!source || existing.sourceEntityId === source.id) &&
		sameProposal(existing, {
			id: input.id,
			operation,
			mentionId,
			targetEntityId: target.id,
			proposedBy: input.proposedBy,
			confidence: input.confidence,
			rationale: input.rationale,
		})
	) {
		return existing;
	}
	throw new MemoryEntityGovernanceError(
		"proposal_conflict",
		"Client proposal key already identifies a different proposal",
	);
}

export async function proposeMemoryEntityResolutionRollback(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		clientProposalKey: string;
		rollbackOfDecisionId: string;
		rationale: string;
		evidence?: Record<string, JsonValue>;
		proposedBy: MemoryEntityActor;
		sourceRunId?: string | null;
		proposedAt: string;
	} & TenantScope,
): Promise<MemoryEntityResolutionDecision> {
	const memoryEntityResolutionDecisions = coreTable(
		db,
		memoryEntityResolutionDecisionsTable,
	);
	input = { ...input, ...normalizeTenantScope(input) };
	const [original] = await db
		.select()
		.from(memoryEntityResolutionDecisions)
		.where(
			and(
				eq(
					memoryEntityResolutionDecisions.organizationId,
					input.organizationId,
				),
				eq(memoryEntityResolutionDecisions.id, input.rollbackOfDecisionId),
			),
		)
		.limit(1);
	if (!original) {
		throw new MemoryEntityGovernanceError(
			"proposal_not_found",
			"Decision to roll back was not found",
		);
	}
	if (original.status !== "accepted" || !original.mentionId) {
		throw new MemoryEntityGovernanceError(
			"invalid_operation",
			"Only an accepted mention resolution can be rolled back",
		);
	}
	const { head } = await getMentionAndHead(db, input, original.mentionId);
	if (head.lastDecisionId !== original.id) {
		throw new MemoryEntityGovernanceError(
			"state_changed",
			"Only the current accepted resolution can be rolled back",
		);
	}
	const restore = original.inverse as MemoryEntityResolutionInverse;
	const target = restore.entityId
		? await requireActiveEntity(db, input, restore.entityId)
		: null;
	const current = await getResolutionById(db, input, head.currentResolutionId);
	const inverse: MemoryEntityResolutionInverse = {
		entityId: head.currentEntityId,
		resolutionId: head.currentResolutionId,
		confidence: current?.confidence ?? null,
	};
	const proposalValues = {
		id: input.id,
		organizationId: input.organizationId,
		clientProposalKey: input.clientProposalKey,
		operation: "rollback" as const,
		mentionId: original.mentionId,
		sourceEntityId: head.currentEntityId,
		targetEntityId: target?.id ?? null,
		status: "proposed" as const,
		confidence: restore.confidence ?? original.confidence,
		rationale: input.rationale,
		evidence: input.evidence ?? {},
		proposedByType: input.proposedBy.type,
		proposedById: input.proposedBy.id,
		sourceRunId: input.sourceRunId ?? null,
		expectedMentionVersion: head.version,
		expectedHeadDecisionId: original.id,
		expectedEntityVersion: target?.version ?? null,
		version: 0,
		rollbackOfDecisionId: original.id,
		inverse,
		proposedAt: input.proposedAt,
	};
	const [created] = await db
		.insert(memoryEntityResolutionDecisions)
		.values(proposalValues)
		.onConflictDoNothing()
		.returning();
	if (created) return created;

	const existing = await readExistingProposal(
		db,
		input,
		input.clientProposalKey,
	);
	if (
		existing &&
		existing.rollbackOfDecisionId === original.id &&
		sameProposal(existing, {
			id: input.id,
			operation: "rollback",
			mentionId: original.mentionId,
			targetEntityId: target?.id ?? null,
			proposedBy: input.proposedBy,
			confidence: restore.confidence ?? original.confidence,
			rationale: input.rationale,
		})
	) {
		return existing;
	}
	throw new MemoryEntityGovernanceError(
		"proposal_conflict",
		"Rollback has already been proposed with different immutable inputs",
	);
}

export interface ReviewMemoryEntityResolutionResult {
	decision: MemoryEntityResolutionDecision;
	resolution: MemoryEntityResolution | null;
	idempotent: boolean;
}

export async function reviewMemoryEntityResolutionProposal(
	db: DbClient,
	input: {
		organizationId: string;
		decisionId: string;
		expectedDecisionVersion: number;
		outcome: "accept" | "reject";
		reviewer: MemoryEntityActor;
		reviewRationale: string;
		resolutionId?: string;
		reviewedAt: string;
	} & TenantScope,
): Promise<ReviewMemoryEntityResolutionResult> {
	const memoryEntityResolutionDecisions = coreTable(
		db,
		memoryEntityResolutionDecisionsTable,
	);
	const memoryEntityResolutionHeads = coreTable(
		db,
		memoryEntityResolutionHeadsTable,
	);
	const memoryEntityResolutions = coreTable(db, memoryEntityResolutionsTable);
	input = { ...input, ...normalizeTenantScope(input) };
	const [decision] = await db
		.select()
		.from(memoryEntityResolutionDecisions)
		.where(
			and(
				eq(
					memoryEntityResolutionDecisions.organizationId,
					input.organizationId,
				),
				eq(memoryEntityResolutionDecisions.id, input.decisionId),
			),
		)
		.limit(1);
	if (!decision) {
		throw new MemoryEntityGovernanceError(
			"proposal_not_found",
			"Resolution proposal was not found",
		);
	}
	if (
		decision.proposedByType === input.reviewer.type &&
		decision.proposedById === input.reviewer.id
	) {
		throw new MemoryEntityGovernanceError(
			"reviewer_not_independent",
			"Proposer cannot review the same entity resolution",
		);
	}
	if (decision.status !== "proposed") {
		const matchingTerminal =
			(input.outcome === "accept" && decision.status === "accepted") ||
			(input.outcome === "reject" && decision.status === "rejected");
		if (!matchingTerminal) {
			throw new MemoryEntityGovernanceError(
				"review_conflict",
				`Proposal is already ${decision.status}`,
			);
		}
		const [resolution] = await db
			.select()
			.from(memoryEntityResolutions)
			.where(eq(memoryEntityResolutions.decisionId, decision.id))
			.limit(1);
		return { decision, resolution: resolution ?? null, idempotent: true };
	}
	if (decision.version !== input.expectedDecisionVersion) {
		throw new MemoryEntityGovernanceError(
			"review_conflict",
			"Proposal version changed before review",
		);
	}

	if (input.outcome === "reject") {
		const [rejected] = await db
			.update(memoryEntityResolutionDecisions)
			.set({
				status: "rejected",
				reviewedByType: input.reviewer.type,
				reviewedById: input.reviewer.id,
				reviewRationale: input.reviewRationale,
				reviewedAt: input.reviewedAt,
				version: sql`${memoryEntityResolutionDecisions.version} + 1`,
			})
			.where(
				and(
					eq(memoryEntityResolutionDecisions.id, decision.id),
					eq(
						memoryEntityResolutionDecisions.organizationId,
						input.organizationId,
					),
					eq(memoryEntityResolutionDecisions.status, "proposed"),
					eq(
						memoryEntityResolutionDecisions.version,
						input.expectedDecisionVersion,
					),
				),
			)
			.returning();
		if (!rejected) {
			throw new MemoryEntityGovernanceError(
				"review_conflict",
				"Proposal was reviewed concurrently",
			);
		}
		return { decision: rejected, resolution: null, idempotent: false };
	}

	if (!input.resolutionId || !decision.mentionId) {
		throw new MemoryEntityGovernanceError(
			"invalid_operation",
			"Acceptance requires a resolution id and mention proposal",
		);
	}
	if (
		!["link_mention", "reassign_mention", "rollback"].includes(
			decision.operation,
		)
	) {
		throw new MemoryEntityGovernanceError(
			"invalid_operation",
			`Operation ${decision.operation} is not implemented by this resolver`,
		);
	}

	const expectedHeadDecisionCondition =
		decision.expectedHeadDecisionId === null
			? isNull(memoryEntityResolutionHeads.lastDecisionId)
			: eq(
					memoryEntityResolutionHeads.lastDecisionId,
					decision.expectedHeadDecisionId,
				);
	const acceptedDecisionExists = exists(
		db
			.select({ one: sql`1` })
			.from(memoryEntityResolutionDecisions)
			.where(
				and(
					eq(memoryEntityResolutionDecisions.id, decision.id),
					eq(memoryEntityResolutionDecisions.status, "accepted"),
					eq(
						memoryEntityResolutionDecisions.reviewedByType,
						input.reviewer.type,
					),
					eq(memoryEntityResolutionDecisions.reviewedById, input.reviewer.id),
				),
			),
	);
	try {
		const coreWrites = [
			db
				.update(memoryEntityResolutionDecisions)
				.set({
					status: "accepted",
					reviewedByType: input.reviewer.type,
					reviewedById: input.reviewer.id,
					reviewRationale: input.reviewRationale,
					reviewedAt: input.reviewedAt,
					appliedAt: input.reviewedAt,
					version: sql`${memoryEntityResolutionDecisions.version} + 1`,
				})
				.where(
					and(
						eq(memoryEntityResolutionDecisions.id, decision.id),
						eq(
							memoryEntityResolutionDecisions.organizationId,
							input.organizationId,
						),
						eq(memoryEntityResolutionDecisions.status, "proposed"),
						eq(
							memoryEntityResolutionDecisions.version,
							input.expectedDecisionVersion,
						),
					),
				)
				.returning({ id: memoryEntityResolutionDecisions.id }),
			db
				.update(memoryEntityResolutionHeads)
				.set({
					version: sql`${memoryEntityResolutionHeads.version} + 1`,
					currentResolutionId: input.resolutionId,
					currentEntityId: decision.targetEntityId,
					lastDecisionId: decision.id,
					updatedAt: input.reviewedAt,
				})
				.where(
					and(
						eq(
							memoryEntityResolutionHeads.organizationId,
							input.organizationId,
						),
						eq(memoryEntityResolutionHeads.mentionId, decision.mentionId),
						eq(
							memoryEntityResolutionHeads.version,
							decision.expectedMentionVersion,
						),
						expectedHeadDecisionCondition,
						acceptedDecisionExists,
					),
				)
				.returning({ mentionId: memoryEntityResolutionHeads.mentionId }),
			db
				.update(memoryEntityResolutions)
				.set({
					status: "revoked",
					validTo: input.reviewedAt,
				})
				.where(
					and(
						eq(memoryEntityResolutions.organizationId, input.organizationId),
						eq(memoryEntityResolutions.mentionId, decision.mentionId),
						eq(memoryEntityResolutions.status, "active"),
					),
				)
				.returning({ id: memoryEntityResolutions.id }),
			db
				.insert(memoryEntityResolutions)
				.values({
					id: input.resolutionId,
					organizationId: input.organizationId,
					mentionId: decision.mentionId,
					entityId: decision.targetEntityId,
					decisionId: decision.id,
					resolutionKind:
						decision.targetEntityId === null ? "unresolved" : "linked",
					status: "active",
					confidence: decision.confidence,
					validFrom: input.reviewedAt,
					validTo: null,
					createdAt: input.reviewedAt,
				})
				.returning(),
		] as const;
		// Migration-owned triggers append projection events in the same database
		// transaction as these canonical writes. Keeping the outbox at the
		// database boundary also covers callers that bypass this query module.
		const batchResults = await db.batch(coreWrites);
		const resolutions = batchResults[3];
		const resolution = resolutions[0];
		if (!resolution) {
			throw new MemoryEntityGovernanceError(
				"state_changed",
				"Resolution was not materialized",
			);
		}
		const [accepted] = await db
			.select()
			.from(memoryEntityResolutionDecisions)
			.where(eq(memoryEntityResolutionDecisions.id, decision.id))
			.limit(1);
		if (accepted?.status !== "accepted") {
			throw new MemoryEntityGovernanceError(
				"state_changed",
				"Accepted decision was not durably materialized",
			);
		}
		return { decision: accepted, resolution, idempotent: false };
	} catch (error) {
		if (error instanceof MemoryEntityGovernanceError) throw error;
		const [terminal] = await db
			.select()
			.from(memoryEntityResolutionDecisions)
			.where(eq(memoryEntityResolutionDecisions.id, decision.id))
			.limit(1);
		if (terminal?.status === "accepted") {
			const [resolution] = await db
				.select()
				.from(memoryEntityResolutions)
				.where(eq(memoryEntityResolutions.decisionId, decision.id))
				.limit(1);
			if (resolution) {
				return {
					decision: terminal,
					resolution,
					idempotent: true,
				};
			}
		}
		throw new MemoryEntityGovernanceError(
			"state_changed",
			"Resolution head or target entity changed before acceptance",
		);
	}
}
