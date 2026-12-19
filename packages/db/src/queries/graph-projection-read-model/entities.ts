import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { knowledgeEntries as d1KnowledgeEntries } from "../../schema/cognitive";
import {
	memoryEntities as d1MemoryEntities,
	memoryEntityMentions as d1MemoryEntityMentions,
	memoryEntityResolutions as d1MemoryEntityResolutions,
} from "../../schema/memory-entities";
import {
	memoryDomains as d1MemoryDomains,
	memoryFacts as d1MemoryFacts,
} from "../../schema/memory-facts";
import { memoryEdges as d1MemoryEdges } from "../../schema/memory-edges";
import { tediRationaleRecords as d1TediRationaleRecords } from "../../schema/rationale-records";
import { tedis as d1Tedis } from "../../schema/tedis";
import { after, first, type EntityInput, type PageInput } from "./shared";

export async function listProjectionTedis(db: DbClient, input: PageInput) {
	const tedis = coreTable(db, d1Tedis);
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
	const tediRationaleRecords = coreTable(db, d1TediRationaleRecords);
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
	const knowledgeEntries = coreTable(db, d1KnowledgeEntries);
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
	const memoryEntities = coreTable(db, d1MemoryEntities);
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
	const memoryEntityResolutions = coreTable(db, d1MemoryEntityResolutions);
	const memoryEntityMentions = coreTable(db, d1MemoryEntityMentions);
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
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
export function getProjectionDomain(db: DbClient, input: EntityInput) {
	const memoryDomains = coreTable(db, d1MemoryDomains);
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
	const tedis = coreTable(db, d1Tedis);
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
	const tediRationaleRecords = coreTable(db, d1TediRationaleRecords);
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
	const knowledgeEntries = coreTable(db, d1KnowledgeEntries);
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
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const memoryEdges = coreTable(db, d1MemoryEdges);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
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
