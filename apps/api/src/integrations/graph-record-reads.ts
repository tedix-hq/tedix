/// <reference path="../../worker-configuration.d.ts" />

import type { RelationType } from "@tedix/api-contract/schemas/memory-graph";
import type {
	GraphRecord,
	GraphRecordKind,
} from "@tedix/db/queries/graph-projection/record-differences";
import { runCypherWithParams } from "./graph-db/client";

type NodeKind = Exclude<GraphRecordKind, "edge">;

const NODE_LABELS = {
	fact: "Fact",
	domain: "Domain",
	tedi: "Tedi",
	decision: "Decision",
	knowledge_entry: "KnowledgeEntry",
	skill: "Skill",
	capability: "Capability",
	entity: "Entity",
} as const satisfies Record<NodeKind, string>;

export const FACT_EDGE_TYPES =
	"CAUSED_BY|CONTRADICTS|SUPERSEDES|APPLIES_TO|LEARNED_FROM|REQUIRES|RELATED_TO|PROMOTED_FROM";

type RecordScope = { organizationId: string; kind: GraphRecordKind };

/** An edge is one relationship of one type between two facts. */
export function graphRecordKey(record: GraphRecord): string {
	return record.edge
		? JSON.stringify([
				record.edge.sourceFactId,
				record.edge.targetFactId,
				record.edge.relationType,
			])
		: record.id;
}

const text = (value: unknown) => (typeof value === "string" ? value : null);

/** The id of a relationship written before edges carried one. */
export const edgeIdWithoutOwn = (
	source: string,
	type: string,
	target: string,
) => `${source}-${type}-${target}`;

/** One page of the graph's records, in a stable order of its own. */
export async function listGraphRecords(
	env: CloudflareEnv,
	input: RecordScope & { after: string | null; limit: number },
): Promise<GraphRecord[]> {
	if (input.kind !== "edge") {
		const rows = await runCypherWithParams(
			env,
			`MATCH (n:${NODE_LABELS[input.kind]} {orgId: $orgId})
			 WHERE n.id > $after
			 RETURN n.id AS id, toString(n.createdAt) AS createdAt
			 ORDER BY n.id LIMIT toInteger($limit)`,
			{
				orgId: input.organizationId,
				after: input.after ?? "",
				limit: input.limit,
			},
		);
		return rows.map((row) => ({
			id: String(row.id),
			createdAt: text(row.createdAt),
			edge: null,
		}));
	}
	const [source, target, type] = input.after
		? (JSON.parse(input.after) as [string, string, string])
		: ["", "", ""];
	const rows = await runCypherWithParams(
		env,
		`MATCH (source:Fact {orgId: $orgId})-[r:${FACT_EDGE_TYPES}]->(target:Fact {orgId: $orgId})
		 WHERE source.id >= $source
			AND (source.id > $source
				OR target.id > $target
				OR (target.id = $target AND type(r) > $type))
		 WITH source.id AS source, target.id AS target, type(r) AS type,
			min(r.id) AS id, min(toString(r.updatedAt)) AS createdAt
		 RETURN id, source, target, type, createdAt
		 ORDER BY source, target, type LIMIT toInteger($limit)`,
		{
			orgId: input.organizationId,
			source,
			target,
			type: type.toUpperCase(),
			limit: input.limit,
		},
	);
	return rows.map((row) => ({
		id:
			text(row.id) ??
			edgeIdWithoutOwn(
				String(row.source),
				String(row.type),
				String(row.target),
			),
		createdAt: text(row.createdAt),
		edge: {
			sourceFactId: String(row.source),
			targetFactId: String(row.target),
			relationType: String(row.type).toLowerCase() as RelationType,
		},
	}));
}

/** A fact or decision as the graph stores it, with every relationship it has. */
export type GraphRecordCopy = {
	id: string;
	properties: Record<string, unknown>;
	relationships: {
		graphId: string;
		type: string;
		direction: "outgoing" | "incoming";
		properties: Record<string, unknown>;
		other: { labels: string[]; id: string | null };
	}[];
};

/** Full copies of the given facts or decisions, in id order. */
export async function readGraphRecordCopies(
	env: CloudflareEnv,
	input: { organizationId: string; kind: "fact" | "decision"; ids: string[] },
): Promise<GraphRecordCopy[]> {
	const rows = await runCypherWithParams(
		env,
		`UNWIND $ids AS id
		 MATCH (f:${NODE_LABELS[input.kind]} {orgId: $orgId, id: id})
		 OPTIONAL MATCH (f)-[r]-(other)
		 WITH f, collect(CASE WHEN r IS NULL THEN NULL ELSE {
			graphId: elementId(r),
			type: type(r),
			direction: CASE WHEN startNode(r) = f THEN 'outgoing' ELSE 'incoming' END,
			properties: properties(r),
			other: {labels: labels(other), id: coalesce(other.id, other.key)}
		 } END) AS relationships
		 RETURN f.id AS id, properties(f) AS properties, relationships
		 ORDER BY id`,
		{ orgId: input.organizationId, ids: input.ids },
	);
	return rows as GraphRecordCopy[];
}

/** The ids each edge between two facts carries in the graph, by record key. */
async function readEdgeIds(
	env: CloudflareEnv,
	organizationId: string,
	records: readonly GraphRecord[],
): Promise<Map<string, string[]>> {
	// Start at the source facts. Left to match a whole edge at once, the planner
	// can start at the wrong end and pass the query time limit.
	const rows = await runCypherWithParams(
		env,
		`UNWIND $sources AS id
		 MATCH (source:Fact {orgId: $orgId, id: id})
		 MATCH (source)-[r:${FACT_EDGE_TYPES}]->(target:Fact {orgId: $orgId})
		 RETURN source.id AS source, target.id AS target, type(r) AS type,
			collect(coalesce(r.id, '')) AS ids`,
		{
			orgId: organizationId,
			sources: [
				...new Set(
					records.flatMap((record) => record.edge?.sourceFactId ?? []),
				),
			],
		},
	);
	return new Map(
		rows.map((row) => [
			JSON.stringify([row.source, row.target, String(row.type).toLowerCase()]),
			row.ids as string[],
		]),
	);
}

/** The given ids that the graph holds, or holds in full when `complete`. */
async function readNodeIds(
	env: CloudflareEnv,
	input: { organizationId: string; kind: NodeKind; ids: string[] },
	complete: boolean,
): Promise<Set<string>> {
	const rows = await runCypherWithParams(
		env,
		`UNWIND $ids AS id
		 MATCH (n:${NODE_LABELS[input.kind]} {orgId: $orgId, id: id})
		 ${
				complete && input.kind === "decision"
					? `WHERE COUNT { (n)-[:DECIDED_BY]->(:Tedi {orgId: $orgId}) } = 1
			AND COUNT { (n)-[:COMPLETED_AS]->(:Outcome {orgId: $orgId}) } = 1`
					: ""
			}
		 RETURN n.id AS id`,
		{ orgId: input.organizationId, ids: input.ids },
	);
	return new Set(rows.map((row) => String(row.id)));
}

/**
 * The given canonical records the graph does not hold in full: a decision also
 * needs its owner and its outcome, and an edge exactly one relationship that
 * carries its id. An upsert restores each of these.
 */
export async function findRecordsMissingInGraph(
	env: CloudflareEnv,
	input: RecordScope & { records: readonly GraphRecord[] },
): Promise<GraphRecord[]> {
	const { organizationId, kind, records } = input;
	if (records.length === 0) return [];
	if (kind === "edge") {
		const edges = await readEdgeIds(env, organizationId, records);
		return records.filter((record) => {
			const ids = edges.get(graphRecordKey(record)) ?? [];
			return ids.length !== 1 || ids[0] !== record.id;
		});
	}
	const ids = records.map((record) => record.id);
	const held = await readNodeIds(env, { organizationId, kind, ids }, true);
	return records.filter((record) => !held.has(record.id));
}

/** The given records the graph still holds in any form. */
export async function findRecordsPresentInGraph(
	env: CloudflareEnv,
	input: RecordScope & { records: readonly GraphRecord[] },
): Promise<GraphRecord[]> {
	const { organizationId, kind, records } = input;
	if (records.length === 0) return [];
	if (kind === "edge") {
		const edges = await readEdgeIds(env, organizationId, records);
		return records.filter((record) => edges.has(graphRecordKey(record)));
	}
	const ids = records.map((record) => record.id);
	const held = await readNodeIds(env, { organizationId, kind, ids }, false);
	return records.filter((record) => held.has(record.id));
}
