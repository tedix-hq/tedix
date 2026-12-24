import { and, asc, eq, gt } from "drizzle-orm";
import type { DbClient } from "../../client";

import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";

import { memoryEdges } from "../../schema/memory-edges";
import { memoryFacts } from "../../schema/memory-facts";
import {
	boundGraphProjectionBatchLimit,
	GRAPH_PROJECTION_BATCH_SIZE,
} from "../graph-projection/lease-cursor";

export type GraphProjectionBackfillPage<T> = {
	rows: T[];
	nextCursor: string | null;
	done: boolean;
};

export type GraphEdgeBackfillRow = typeof memoryEdges.$inferSelect & {
	organizationId: string;
};

export async function readGraphEdgeBackfillPage(
	db: DbClient,
	organizationId: string,
	options?: { afterId?: string; limit?: number },
): Promise<GraphProjectionBackfillPage<GraphEdgeBackfillRow>> {
	const limit = boundGraphProjectionBatchLimit(
		options?.limit ?? GRAPH_PROJECTION_BATCH_SIZE,
	);
	const alias = sqliteAlias;
	const sourceFact = alias(memoryFacts, "graph_projection_source_fact");
	const targetFact = alias(memoryFacts, "graph_projection_target_fact");
	const rows = await db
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
				eq(sourceFact.organizationId, organizationId),
				eq(targetFact.organizationId, organizationId),
				options?.afterId ? gt(memoryEdges.id, options.afterId) : undefined,
			),
		)
		.orderBy(asc(memoryEdges.id))
		.limit(limit + 1);
	const done = rows.length <= limit;
	const page = rows.slice(0, limit);
	return {
		rows: page,
		nextCursor: done ? null : (page.at(-1)?.id ?? null),
		done,
	};
}
