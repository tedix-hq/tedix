/**
 * Finds single records that differ between the canonical store and the graph,
 * and queues ordinary outbox events for them. Nothing here changes a canonical
 * row, a cursor, a lease or an epoch.
 */

import type { RelationType } from "@tedix/api-contract/schemas/memory-graph";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { anyIds } from "../../core-store/pg-sql";
import { orgCapabilities } from "../../schema-pg/tables/mcp";
import {
	graphProjectionConsumers,
	graphProjectionOutbox,
	knowledgeEntries,
	memoryDomains,
	memoryEdges,
	memoryEntities,
	memoryFacts,
} from "../../schema-pg/tables/memory";
import { skillEntries } from "../../schema-pg/tables/skills";
import { tediRationaleRecords, tedis } from "../../schema-pg/tables/tedis";

const NODE_TABLES = {
	fact: {
		id: memoryFacts.id,
		organizationId: memoryFacts.organizationId,
		createdAt: memoryFacts.createdAt,
		table: memoryFacts,
	},
	domain: {
		id: memoryDomains.id,
		organizationId: memoryDomains.organizationId,
		createdAt: memoryDomains.createdAt,
		table: memoryDomains,
	},
	tedi: {
		id: tedis.id,
		organizationId: tedis.organizationId,
		createdAt: tedis.createdAt,
		table: tedis,
	},
	decision: {
		id: tediRationaleRecords.id,
		organizationId: tediRationaleRecords.orgId,
		createdAt: tediRationaleRecords.createdAt,
		table: tediRationaleRecords,
	},
	knowledge_entry: {
		id: knowledgeEntries.id,
		organizationId: knowledgeEntries.organizationId,
		createdAt: knowledgeEntries.createdAt,
		table: knowledgeEntries,
	},
	skill: {
		id: skillEntries.id,
		organizationId: skillEntries.organizationId,
		createdAt: skillEntries.createdAt,
		table: skillEntries,
	},
	capability: {
		id: orgCapabilities.id,
		organizationId: orgCapabilities.organizationId,
		createdAt: orgCapabilities.createdAt,
		table: orgCapabilities,
	},
	entity: {
		id: memoryEntities.id,
		organizationId: memoryEntities.organizationId,
		createdAt: memoryEntities.createdAt,
		table: memoryEntities,
	},
} as const;

type NodeKind = keyof typeof NODE_TABLES;
export type GraphRecordKind = NodeKind | "edge";

export type GraphRecordEdge = {
	sourceFactId: string;
	targetFactId: string;
	relationType: RelationType;
};

export type GraphRecord = {
	id: string;
	createdAt: string | null;
	/** Set for edges only: the graph identifies an edge by these three values. */
	edge: GraphRecordEdge | null;
};

type RecordScope = { organizationId: string; kind: GraphRecordKind };

function selectEdges(db: DbClient) {
	return db
		.select({
			id: memoryEdges.id,
			createdAt: memoryEdges.createdAt,
			edge: {
				sourceFactId: memoryEdges.sourceFactId,
				targetFactId: memoryEdges.targetFactId,
				relationType: memoryEdges.relationType,
			},
		})
		.from(memoryEdges)
		.innerJoin(memoryFacts, eq(memoryFacts.id, memoryEdges.sourceFactId));
}

function selectNodes(db: DbClient, kind: NodeKind) {
	const source = NODE_TABLES[kind];
	return db
		.select({
			id: sql<string>`${source.id}`.as("id"),
			createdAt: sql<string | null>`${source.createdAt}::text`.as("created_at"),
			edge: sql<null>`NULL`.as("edge"),
		})
		.from(source.table);
}

/** One page of canonical records in id order. */
export async function listCanonicalGraphRecords(
	db: DbClient,
	input: RecordScope & { after: string | null; limit: number },
): Promise<GraphRecord[]> {
	if (input.kind === "edge")
		return selectEdges(db)
			.where(
				and(
					eq(memoryFacts.organizationId, input.organizationId),
					input.after === null ? undefined : gt(memoryEdges.id, input.after),
				),
			)
			.orderBy(asc(memoryEdges.id))
			.limit(input.limit);
	const source = NODE_TABLES[input.kind];
	return selectNodes(db, input.kind)
		.where(
			and(
				eq(source.organizationId, input.organizationId),
				input.after === null ? undefined : gt(source.id, input.after),
			),
		)
		.orderBy(asc(source.id))
		.limit(input.limit);
}

/** The canonical records that exist now for these ids. */
export async function readCanonicalGraphRecords(
	db: DbClient,
	input: RecordScope & { ids: string[] },
): Promise<GraphRecord[]> {
	if (input.ids.length === 0) return [];
	if (input.kind === "edge")
		return selectEdges(db).where(
			and(
				eq(memoryFacts.organizationId, input.organizationId),
				anyIds(memoryEdges.id, input.ids),
			),
		);
	const source = NODE_TABLES[input.kind];
	return selectNodes(db, input.kind).where(
		and(
			eq(source.organizationId, input.organizationId),
			anyIds(source.id, input.ids),
		),
	);
}

/** Every canonical edge that starts at one of these facts. */
export async function readCanonicalGraphEdgesFrom(
	db: DbClient,
	input: { organizationId: string; sourceFactIds: string[] },
): Promise<GraphRecord[]> {
	if (input.sourceFactIds.length === 0) return [];
	return selectEdges(db).where(
		and(
			eq(memoryFacts.organizationId, input.organizationId),
			anyIds(memoryEdges.sourceFactId, input.sourceFactIds),
		),
	);
}

/**
 * The ids that still have an event waiting for the drain. Their two sides may
 * differ only because the graph has not caught up.
 */
export async function listPendingGraphRecordIds(
	db: DbClient,
	input: RecordScope & { ids: string[] },
): Promise<Set<string>> {
	if (input.ids.length === 0) return new Set();
	// Edge tombstones carry the edge id with a suffix: `<id>:old:<uuid>`.
	const recordId =
		input.kind === "edge"
			? sql<string>`split_part(${graphProjectionOutbox.entityId}, ':', 1)`
			: sql<string>`${graphProjectionOutbox.entityId}`;
	const rows = await db
		.selectDistinct({ id: recordId.as("id") })
		.from(graphProjectionOutbox)
		.where(
			and(
				eq(graphProjectionOutbox.organizationId, input.organizationId),
				eq(graphProjectionOutbox.entityKind, input.kind),
				sql`${graphProjectionOutbox.sequence} > coalesce((
					SELECT ${graphProjectionConsumers.lastProjectedSequence}
					FROM ${graphProjectionConsumers}
					WHERE ${graphProjectionConsumers.organizationId} = ${input.organizationId}
				), 0)`,
				anyIds(recordId, input.ids),
			),
		);
	return new Set(rows.map((row) => row.id));
}

/**
 * Queue an upsert for each record that still exists and a delete for each one
 * that does not. Both conditions are checked by the insert itself.
 */
export async function queueGraphRecordRepairs(
	db: DbClient,
	input: RecordScope & { upsertIds: string[]; deletes: GraphRecord[] },
): Promise<{ upserts: string[]; deletes: string[] }> {
	const { organizationId, kind } = input;
	const deletes = JSON.stringify(input.deletes);
	const source = kind === "edge" ? null : NODE_TABLES[kind];
	const existing = source
		? sql`SELECT ${source.id} AS id FROM ${source.table}
			WHERE ${source.organizationId} = ${organizationId}
				AND ${anyIds(source.id, input.upsertIds)}`
		: sql`SELECT ${memoryEdges.id} AS id FROM ${memoryEdges}
			INNER JOIN ${memoryFacts} ON ${memoryFacts.id} = ${memoryEdges.sourceFactId}
			WHERE ${memoryFacts.organizationId} = ${organizationId}
				AND ${anyIds(memoryEdges.id, input.upsertIds)}`;
	const stillCanonical = source
		? sql`SELECT 1 FROM ${source.table}
			WHERE ${source.organizationId} = ${organizationId}
				AND ${source.id} = record.value->>'id'`
		: sql`SELECT 1 FROM ${memoryEdges}
			WHERE ${memoryEdges.sourceFactId} = record.value#>>'{edge,sourceFactId}'
				AND ${memoryEdges.targetFactId} = record.value#>>'{edge,targetFactId}'
				AND ${memoryEdges.relationType} = record.value#>>'{edge,relationType}'`;
	const [upserted, deleted] = await db.batch([
		db.all<{ id: string }>(sql`
			INSERT INTO graph_projection_outbox
				(event_id, organization_id, entity_kind, entity_id, operation)
			SELECT gen_random_uuid()::text, ${organizationId}, ${kind}, existing.id, 'upsert'
			FROM (${existing}) AS existing
			RETURNING entity_id AS id`),
		db.all<{ id: string }>(sql`
			INSERT INTO graph_projection_outbox
				(event_id, organization_id, entity_kind, entity_id, operation, payload)
			SELECT gen_random_uuid()::text, ${organizationId}, ${kind},
				record.value->>'id', 'delete', nullif(record.value->'edge', 'null'::jsonb)
			FROM jsonb_array_elements(${deletes}::text::jsonb) AS record(value)
			WHERE NOT EXISTS (${stillCanonical})
			RETURNING entity_id AS id`),
	]);
	return {
		upserts: upserted.map((row) => row.id),
		deletes: deleted.map((row) => row.id),
	};
}
