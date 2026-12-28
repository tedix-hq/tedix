import {
	knowledgeEntries,
	memoryDomains,
	memoryEdges,
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutions,
	memoryFacts,
} from "../../schema-pg/tables/memory";
import { tediRationaleRecords, tedis } from "../../schema-pg/tables/tedis";

import { and, asc, eq, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { anyIds } from "../../core-store/pg-sql";

import { after, first, type EntityInput, type PageInput } from "./shared";

export async function listProjectionTedis(db: DbClient, input: PageInput) {
	return db
		.select()
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, input.organizationId),
				after(tedis.id, input.afterId),
			),
		)
		.orderBy(asc(tedis.id))
		.limit(input.limit);
}
export async function listProjectionDecisions(db: DbClient, input: PageInput) {
	return db
		.select()
		.from(tediRationaleRecords)
		.where(
			and(
				eq(tediRationaleRecords.orgId, input.organizationId),
				after(tediRationaleRecords.id, input.afterId),
			),
		)
		.orderBy(asc(tediRationaleRecords.id))
		.limit(input.limit);
}
export async function listProjectionKnowledgeEntries(
	db: DbClient,
	input: PageInput,
) {
	return db
		.select()
		.from(knowledgeEntries)
		.where(
			and(
				eq(knowledgeEntries.organizationId, input.organizationId),
				after(knowledgeEntries.id, input.afterId),
			),
		)
		.orderBy(asc(knowledgeEntries.id))
		.limit(input.limit);
}
export async function listProjectionEntities(db: DbClient, input: PageInput) {
	return db
		.select()
		.from(memoryEntities)
		.where(
			and(
				eq(memoryEntities.organizationId, input.organizationId),
				after(memoryEntities.id, input.afterId),
			),
		)
		.orderBy(asc(memoryEntities.id))
		.limit(input.limit);
}
export async function listProjectionEntityResolutions(
	db: DbClient,
	input: PageInput,
) {
	return db
		.select({
			id: memoryEntityResolutions.id,
			organizationId: memoryEntityResolutions.organizationId,
			mentionId: memoryEntityResolutions.mentionId,
			entityId: memoryEntityResolutions.entityId,
			decisionId: memoryEntityResolutions.decisionId,
			confidence: memoryEntityResolutions.confidence,
			validFrom: memoryEntityResolutions.validFrom,
			validTo: memoryEntityResolutions.validTo,
			status: memoryEntityResolutions.status,
			sourceFactId: memoryEntityMentions.sourceFactId,
		})
		.from(memoryEntityResolutions)
		.innerJoin(
			memoryEntityMentions,
			and(
				eq(memoryEntityMentions.id, memoryEntityResolutions.mentionId),
				eq(
					memoryEntityMentions.organizationId,
					memoryEntityResolutions.organizationId,
				),
			),
		)
		.where(
			and(
				eq(memoryEntityResolutions.organizationId, input.organizationId),
				isNotNull(memoryEntityResolutions.entityId),
				after(memoryEntityResolutions.id, input.afterId),
			),
		)
		.orderBy(asc(memoryEntityResolutions.id))
		.limit(input.limit);
}

export function getProjectionFact(db: DbClient, input: EntityInput) {
	return first(
		db
			.select()
			.from(memoryFacts)
			.where(
				and(
					eq(memoryFacts.id, input.entityId),
					eq(memoryFacts.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}
/** Several facts of one organization in a single read; unknown ids are left out. */
export async function listProjectionFactsByIds(
	db: DbClient,
	input: { organizationId: string; entityIds: string[] },
) {
	if (input.entityIds.length === 0) return [];
	return db
		.select()
		.from(memoryFacts)
		.where(
			and(
				anyIds(memoryFacts.id, input.entityIds),
				eq(memoryFacts.organizationId, input.organizationId),
			),
		);
}
export function getProjectionDomain(db: DbClient, input: EntityInput) {
	return first(
		db
			.select()
			.from(memoryDomains)
			.where(
				and(
					eq(memoryDomains.id, input.entityId),
					eq(memoryDomains.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}
export function getProjectionTedi(db: DbClient, input: EntityInput) {
	return first(
		db
			.select()
			.from(tedis)
			.where(
				and(
					eq(tedis.id, input.entityId),
					eq(tedis.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}
export function getProjectionDecision(db: DbClient, input: EntityInput) {
	return first(
		db
			.select()
			.from(tediRationaleRecords)
			.where(
				and(
					eq(tediRationaleRecords.id, input.entityId),
					eq(tediRationaleRecords.orgId, input.organizationId),
				),
			)
			.limit(1),
	);
}
export function getProjectionKnowledgeEntry(db: DbClient, input: EntityInput) {
	return first(
		db
			.select()
			.from(knowledgeEntries)
			.where(
				and(
					eq(knowledgeEntries.id, input.entityId),
					eq(knowledgeEntries.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}
export function getProjectionEdge(db: DbClient, input: EntityInput) {
	const sourceFact = alias(memoryFacts, "projection_edge_source");
	const targetFact = alias(memoryFacts, "projection_edge_target");
	return first(
		db
			.select({
				id: memoryEdges.id,
				sourceFactId: memoryEdges.sourceFactId,
				targetFactId: memoryEdges.targetFactId,
				relationType: memoryEdges.relationType,
				strength: memoryEdges.strength,
				context: memoryEdges.context,
				createdAt: memoryEdges.createdAt,
				organizationId: sourceFact.organizationId,
			})
			.from(memoryEdges)
			.innerJoin(sourceFact, eq(sourceFact.id, memoryEdges.sourceFactId))
			.innerJoin(targetFact, eq(targetFact.id, memoryEdges.targetFactId))
			.where(
				and(
					eq(memoryEdges.id, input.entityId),
					eq(sourceFact.organizationId, input.organizationId),
					eq(targetFact.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}
