import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { WorkItemDisposition } from "../../schema/work-item-enums";
import {
	workItemRelations as schemaWorkItemRelations,
	workItems as schemaWorkItems,
} from "../../schema/work-items";
import { chunkForBoundParams } from "../../utils/batch";
import { ORG_GRAPH_IN_LIST_CHUNK, TERMINAL_DISPOSITIONS } from "./shared";

/** Depth bound for the recursive downstream closure and its cycle guard. */
const ORG_GRAPH_MAX_DEPTH = 64;

/** Cap on `blocks` edges pulled into the scan; `truncated` flags a cap hit. */
const ORG_GRAPH_EDGE_SCAN_CAP = 2000;

export interface OrgGraphRootBlocker {
	id: string;
	title: string;
	disposition: WorkItemDisposition;
	/** Canonical accountable principal for the root blocker. */
	ownerTediId: string | null;
	/** Distinct non-terminal items transitively reachable along `blocks` edges. */
	downstreamBlockedCount: number;
}

export interface OrgGraphBlockerTedi {
	tediId: string;
	rootBlockerCount: number;
	/** Sum of downstreamBlockedCount over this tedi's root blockers. */
	downstreamImpact: number;
}

export interface OrgGraphBlockerCounts {
	/** Work items not in a terminal disposition. */
	totalNonTerminal: number;
	/** Distinct non-terminal items with at least one non-terminal `blocks` blocker. */
	blockedCount: number;
	/** Total root blockers found (rootBlockers is the top-`limit` slice). */
	rootBlockerCount: number;
	/** `blocks` edges (non-terminal both ends) examined. */
	scannedCount: number;
	/** The edge scan hit the cap — partial view. */
	truncated: boolean;
}

/** A `blocks` relation runs from blocker to dependent; both must be live in scope. */
function canonEdgeQuery(db: DbClient, orgId: string, projectId?: string) {
	const workItemRelations = coreTable(db, schemaWorkItemRelations);
	const workItems = coreTable(db, schemaWorkItems);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const relation = workItemRelations;
	const wb = alias(workItems, "wb");
	const wd = alias(workItems, "wd");
	return db
		.select({
			blocker: sql<string>`${relation.fromWorkItemId}`.as("blocker"),
			dependent: sql<string>`${relation.toWorkItemId}`.as("dependent"),
		})
		.from(relation)
		.innerJoin(wb, and(eq(wb.id, relation.fromWorkItemId), eq(wb.orgId, orgId)))
		.innerJoin(wd, and(eq(wd.id, relation.toWorkItemId), eq(wd.orgId, orgId)))
		.where(
			and(
				eq(relation.orgId, orgId),
				eq(relation.relationType, "blocks"),
				notInArray(wb.disposition, TERMINAL_DISPOSITIONS),
				notInArray(wd.disposition, TERMINAL_DISPOSITIONS),
				projectId ? eq(wb.projectId, projectId) : undefined,
				projectId ? eq(wd.projectId, projectId) : undefined,
			),
		);
}

export async function getOrgGraphBlockers(
	db: DbClient,
	orgId: string,
	projectId: string | undefined,
	limit: number,
): Promise<{
	rootBlockers: OrgGraphRootBlocker[];
	blockerTedis: OrgGraphBlockerTedi[];
	counts: OrgGraphBlockerCounts;
}> {
	const workItems = coreTable(db, schemaWorkItems);
	const projectWhere = projectId
		? eq(workItems.projectId, projectId)
		: undefined;
	const totalNonTerminal = await db.$count(
		workItems,
		and(
			eq(workItems.orgId, orgId),
			projectWhere,
			notInArray(workItems.disposition, TERMINAL_DISPOSITIONS),
		),
	);

	// A root blocks at least one live item and is not itself blocked by a live item.
	const canonEdge = db
		.$with("canon_edge")
		.as(canonEdgeQuery(db, orgId, projectId));
	const edgeRows = await db
		.with(canonEdge)
		.select({ blocker: canonEdge.blocker, dependent: canonEdge.dependent })
		.from(canonEdge)
		.orderBy(canonEdge.blocker, canonEdge.dependent)
		.limit(ORG_GRAPH_EDGE_SCAN_CAP + 1);

	const truncated = edgeRows.length > ORG_GRAPH_EDGE_SCAN_CAP;
	const edges = edgeRows.slice(0, ORG_GRAPH_EDGE_SCAN_CAP);

	const blockerIds = new Set<string>();
	const dependentIds = new Set<string>();
	for (const edge of edges) {
		blockerIds.add(edge.blocker);
		dependentIds.add(edge.dependent);
	}
	const rootIds = [...blockerIds].filter((id) => !dependentIds.has(id));

	// A depth bound stops cycles, and DISTINCT counts shared descendants only once.
	const downstream = new Map<string, number>();
	if (rootIds.length > 0) {
		// Drizzle cannot express this recursive CTE.
		const reachRows = (await db.all(
			sql`WITH RECURSIVE canon_edge AS ${canonEdgeQuery(db, orgId, projectId)},
				reach(seed, node, depth) AS (
					SELECT blocker, dependent, 1 FROM canon_edge
					UNION
					SELECT reach.seed, e.dependent, reach.depth + 1
					FROM reach
					JOIN canon_edge e ON e.blocker = reach.node
					WHERE reach.depth < ${ORG_GRAPH_MAX_DEPTH}
				)
				SELECT seed, COUNT(DISTINCT node) AS downstream
				FROM reach
				WHERE node <> seed
				GROUP BY seed`,
		)) as Array<{ seed: string; downstream: unknown }>;
		for (const row of reachRows) {
			downstream.set(row.seed, Number(row.downstream ?? 0));
		}
	}

	// Hydrate every root so owner totals include roots outside the returned slice.
	const rootDetail = new Map<
		string,
		{
			title: string;
			disposition: WorkItemDisposition;
			accountableOwnerId: string | null;
		}
	>();
	for (const idChunk of chunkForBoundParams(rootIds, ORG_GRAPH_IN_LIST_CHUNK)) {
		const rows = await db
			.select({
				id: workItems.id,
				title: workItems.title,
				disposition: workItems.disposition,
				accountableOwnerId: workItems.accountableOwnerId,
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					projectWhere,
					inArray(workItems.id, idChunk),
				),
			);
		for (const row of rows) {
			rootDetail.set(row.id, {
				title: row.title,
				disposition: row.disposition,
				accountableOwnerId: row.accountableOwnerId,
			});
		}
	}

	const allRoots: OrgGraphRootBlocker[] = rootIds
		.map((id) => {
			const detail = rootDetail.get(id);
			return {
				id,
				title: detail?.title ?? "",
				disposition: detail?.disposition ?? "accepted",
				ownerTediId: detail?.accountableOwnerId ?? null,
				downstreamBlockedCount: downstream.get(id) ?? 0,
			} satisfies OrgGraphRootBlocker;
		})
		.sort((a, b) => {
			if (a.downstreamBlockedCount !== b.downstreamBlockedCount) {
				return b.downstreamBlockedCount - a.downstreamBlockedCount;
			}
			return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		});

	const tediAgg = new Map<
		string,
		{ rootBlockerCount: number; downstreamImpact: number }
	>();
	for (const root of allRoots) {
		if (!root.ownerTediId) continue;
		const entry = tediAgg.get(root.ownerTediId) ?? {
			rootBlockerCount: 0,
			downstreamImpact: 0,
		};
		entry.rootBlockerCount += 1;
		entry.downstreamImpact += root.downstreamBlockedCount;
		tediAgg.set(root.ownerTediId, entry);
	}
	const blockerTedis: OrgGraphBlockerTedi[] = [...tediAgg.entries()]
		.map(([tediId, agg]) => ({ tediId, ...agg }))
		.sort((a, b) => {
			if (a.downstreamImpact !== b.downstreamImpact) {
				return b.downstreamImpact - a.downstreamImpact;
			}
			if (a.rootBlockerCount !== b.rootBlockerCount) {
				return b.rootBlockerCount - a.rootBlockerCount;
			}
			return a.tediId < b.tediId ? -1 : a.tediId > b.tediId ? 1 : 0;
		});

	return {
		rootBlockers: allRoots.slice(0, limit),
		blockerTedis,
		counts: {
			totalNonTerminal,
			blockedCount: dependentIds.size,
			rootBlockerCount: rootIds.length,
			scannedCount: edges.length,
			truncated,
		},
	};
}
