import { and, asc, eq, getColumns, gt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { type GraphProjectionOutboxEvent } from "../../schema/graph-projection";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { coreStore, jsonRead } from "../../core-store/dialect";
import {
	memoryDomains as d1MemoryDomains,
	memoryFacts as d1MemoryFacts,
} from "../../schema/memory-facts";
import { memoryEdges as d1MemoryEdges } from "../../schema/memory-edges";
import { tedis } from "../../schema/tedis";
import { tediRationaleRecords } from "../../schema/rationale-records";
import { knowledgeEntries, skillEntries } from "../../schema/cognitive";
import { projects } from "../../schema/projects";
import { workItems } from "../../schema/work-items";
import { workItemSources } from "../../schema/work-item-sources";
import { decisionEdges } from "../../schema/decision-graph";
import { orgCapabilities, capabilityLinks } from "../../schema/capabilities";
import { tediExpertise } from "../../schema/tedi-expertise";
import {
	boundGraphProjectionBatchLimit,
	GRAPH_PROJECTION_BATCH_SIZE,
} from "./lease-cursor";

export type GraphProjectionBackfillPage<T> = {
	rows: T[];
	nextCursor: string | null;
	done: boolean;
};

const projectionHydrationTables = {
	fact: d1MemoryFacts,
	edge: d1MemoryEdges,
	domain: d1MemoryDomains,
	tedi: tedis,
	decision: tediRationaleRecords,
	knowledge_entry: knowledgeEntries,
	skill: skillEntries,
	project: projects,
	work_item: workItems,
	work_item_source: workItemSources,
	decision_edge: decisionEdges,
	tedi_expertise: tediExpertise,
	capability: orgCapabilities,
	capability_link: capabilityLinks,
};

/** Hydrate physical snake_case rows in one set query, preserving input order and tombstones. */
export async function hydrateCanonicalGraphProjectionRows(
	db: DbClient,
	events: GraphProjectionOutboxEvent[],
): Promise<Array<Record<string, unknown> | null>> {
	const input = events.flatMap((event, position) => {
		if (event.operation === "delete") return [];
		if (
			event.entityKind === "entity" ||
			event.entityKind === "entity_resolution"
		)
			throw new Error(
				`Entity projection kind ${event.entityKind} requires governed hydration`,
			);
		return [
			{
				position,
				kind: event.entityKind,
				id: event.entityId,
				org: event.organizationId,
			},
		];
	});
	const result: Array<Record<string, unknown> | null> = events.map(() => null);
	if (!input.length) return result;
	const postgres = coreStore(db) === "postgres";
	const alias = postgres
		? (pgAlias as unknown as typeof sqliteAlias)
		: sqliteAlias;
	const document = JSON.stringify(input);
	const inputs = db.$with("hydration_input").as(
		db
			.select({
				position: jsonRead(db, sql`value`, ["position"], "number").as(
					"position",
				),
				kind: jsonRead(db, sql`value`, ["kind"]).as("kind"),
				id: jsonRead(db, sql`value`, ["id"]).as("id"),
				org: jsonRead(db, sql`value`, ["org"]).as("org"),
			})
			.from(
				postgres
					? sql`jsonb_array_elements(${document}::text::jsonb) AS events(value)`
					: sql`json_each(${document})`,
			),
	);
	const branches = [...new Set(input.map((event) => event.kind))].map(
		(kind) => {
			const canonical = alias(
				coreTable(db, projectionHydrationTables[kind]),
				"canonical",
			);
			const ownerFact = alias(coreTable(db, d1MemoryFacts), "owner_fact");
			const ownerTedi = alias(coreTable(db, tedis), "owner_tedi");
			const through = kind === "edge" || kind === "tedi_expertise";
			const organization =
				kind === "edge"
					? ownerFact.organizationId
					: kind === "tedi_expertise"
						? ownerTedi.organizationId
						: sql`canonical.${sql.identifier(["decision", "project", "work_item", "work_item_source", "decision_edge"].includes(kind) ? "org_id" : "organization_id")}`;
			const fields = Object.values(getColumns(canonical)).flatMap((column) => [
				sql.raw("'" + column.name.replaceAll("'", "''") + "'"),
				sql`canonical.${sql.identifier(column.name)}`,
			]);
			if (through) fields.push(sql`'organization_id'`, sql`${organization}`);
			const row = postgres
				? sql`to_jsonb(${canonical}) ${through ? sql`|| jsonb_build_object('organization_id', ${organization})` : sql``}`
				: sql`json_object(${sql.join(fields, sql`, `)})`;
			let query = db
				.select({
					position: sql<number>`${inputs.position}`.as("position"),
					row: row.as("row"),
				})
				.from(inputs)
				.innerJoin(canonical, eq(canonical.id, inputs.id))
				.$dynamic();
			if (kind === "edge")
				query = query.innerJoin(
					ownerFact,
					sql`${ownerFact.id} = canonical.source_fact_id`,
				);
			if (kind === "tedi_expertise")
				query = query.innerJoin(
					ownerTedi,
					sql`${ownerTedi.id} = canonical.tedi_id`,
				);
			return query.where(
				and(eq(inputs.kind, kind), eq(sql`${organization}`, inputs.org)),
			);
		},
	);
	const [first, ...rest] = branches;
	const hydrated = rest
		.reduce((query, branch) => query.unionAll(branch), first!)
		.as("hydrated");
	const rows = await db
		.with(inputs)
		.select({ position: hydrated.position, row: hydrated.row })
		.from(hydrated);
	for (const row of rows)
		result[Number(row.position)] =
			typeof row.row === "string"
				? JSON.parse(row.row)
				: (row.row as Record<string, unknown>);
	return result;
}

/**
 * Stable full-fact scan for baseline repair. Deliberately no lifecycle,
 * memory-scope, use-policy, or graph-anchor filter: Neo4j must receive
 * archived/invalidated state and graph anchors too.
 */
export async function readGraphFactBackfillPage(
	db: DbClient,
	organizationId: string,
	options?: { afterId?: string; limit?: number },
): Promise<GraphProjectionBackfillPage<typeof d1MemoryFacts.$inferSelect>> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const limit = boundGraphProjectionBatchLimit(
		options?.limit ?? GRAPH_PROJECTION_BATCH_SIZE,
	);
	const rows = await db
		.select()
		.from(memoryFacts)
		.where(
			and(
				eq(memoryFacts.organizationId, organizationId),
				options?.afterId ? gt(memoryFacts.id, options.afterId) : undefined,
			),
		)
		.orderBy(asc(memoryFacts.id))
		.limit(limit + 1);
	const done = rows.length <= limit;
	const page = rows.slice(0, limit);
	return {
		rows: page,
		nextCursor: done ? null : (page.at(-1)?.id ?? null),
		done,
	};
}

export async function readGraphDomainBackfillPage(
	db: DbClient,
	organizationId: string,
	options?: { afterId?: string; limit?: number },
): Promise<GraphProjectionBackfillPage<typeof d1MemoryDomains.$inferSelect>> {
	const memoryDomains = coreTable(db, d1MemoryDomains);
	const limit = boundGraphProjectionBatchLimit(
		options?.limit ?? GRAPH_PROJECTION_BATCH_SIZE,
	);
	const rows = await db
		.select()
		.from(memoryDomains)
		.where(
			and(
				eq(memoryDomains.organizationId, organizationId),
				options?.afterId ? gt(memoryDomains.id, options.afterId) : undefined,
			),
		)
		.orderBy(asc(memoryDomains.id))
		.limit(limit + 1);
	const done = rows.length <= limit;
	const page = rows.slice(0, limit);
	return {
		rows: page,
		nextCursor: done ? null : (page.at(-1)?.id ?? null),
		done,
	};
}

export type GraphEdgeBackfillRow = typeof d1MemoryEdges.$inferSelect & {
	organizationId: string;
};

export async function readGraphEdgeBackfillPage(
	db: DbClient,
	organizationId: string,
	options?: { afterId?: string; limit?: number },
): Promise<GraphProjectionBackfillPage<GraphEdgeBackfillRow>> {
	const memoryFacts = coreTable(db, d1MemoryFacts);
	const memoryEdges = coreTable(db, d1MemoryEdges);
	const limit = boundGraphProjectionBatchLimit(
		options?.limit ?? GRAPH_PROJECTION_BATCH_SIZE,
	);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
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
