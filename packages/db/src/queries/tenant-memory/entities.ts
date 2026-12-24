import { and, eq } from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { memoryEdges } from "../../schema/memory-edges";
import { memoryFacts } from "../../schema/memory-facts";
import { first, type EntityInput } from "../graph-projection-read-model/shared";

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
export function getProjectionEdge(db: DbClient, input: EntityInput) {
	const alias = sqliteAlias;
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
