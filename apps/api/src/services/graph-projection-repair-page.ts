import type { memoryEdges } from "@tedix/db/schema/memory-edges";
import type { memoryFacts } from "@tedix/db/schema/memory-facts";
import type { GraphWriter } from "../integrations/graph-db/graph-writer";
import { processProjectionBatch } from "../integrations/graph-db/projection-batch";
import { stampSyncEvent } from "../integrations/graph-db/sync-event-payload";
import type { SyncEvent } from "../integrations/graph-db/types";
import {
	graphDomainFromCanonical,
	graphEdgeFromCanonical,
	graphFactFromCanonical,
} from "./graph-canonical-mapping";
import { GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING } from "./graph-repair-events";

export const DEFAULT_REPAIR_PAGE_SIZE = 100;
export const GRAPH_PROJECTION_DECISION_PREDECESSOR_PAGE_SIZE = 50;

/**
 * Keep canonical baseline reads well below Workers' per-invocation D1 query
 * ceiling. Router-owned lease/checkpoint writes and any post-repair drain use
 * the remaining headroom.
 */
export const GRAPH_PROJECTION_REPAIR_D1_QUERY_BUDGET = 200;
export const GRAPH_PROJECTION_REPAIR_CLEANUP_D1_QUERY_BUDGET = 200;
export const GRAPH_PROJECTION_REPAIR_MAX_PAGES = 100;
export const GRAPH_PROJECTION_REPAIR_D1_QUERIES_PER_PAGE_HEADROOM = 3;
export const GRAPH_PROJECTION_REPAIR_D1_FIXED_HEADROOM = 250;
export const GRAPH_PROJECTION_REPAIR_D1_QUERY_CEILING =
	GRAPH_PROJECTION_REPAIR_D1_QUERY_BUDGET +
	GRAPH_PROJECTION_REPAIR_CLEANUP_D1_QUERY_BUDGET +
	GRAPH_PROJECTION_REPAIR_MAX_PAGES *
		GRAPH_PROJECTION_REPAIR_D1_QUERIES_PER_PAGE_HEADROOM +
	GRAPH_PROJECTION_REPAIR_D1_FIXED_HEADROOM;
export const GRAPH_PROJECTION_SYNC_D1_QUERY_CEILING =
	GRAPH_PROJECTION_REPAIR_D1_QUERY_CEILING +
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING;

/**
 * Every baseline-repair phase reads a complete canonical page with one
 * set-based Drizzle SELECT. Keeping the bound explicit makes future page-reader
 * changes fail review/tests instead of silently eroding the invocation budget.
 */
export const GRAPH_PROJECTION_REPAIR_PAGE_D1_QUERY_UPPER_BOUND = 1;

export class GraphProjectionRepairQueryBudgetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GraphProjectionRepairQueryBudgetError";
	}
}

export async function requireSuccessfulBatch(
	events: SyncEvent[],
	writer: GraphWriter,
): Promise<void> {
	await processProjectionBatch(events, writer);
}

export async function projectDomainRepairPage(
	writer: GraphWriter,
	rows: Parameters<typeof graphDomainFromCanonical>[0][],
	projectionEpoch: string,
	repairEpoch: string,
): Promise<void> {
	await requireSuccessfulBatch(
		rows.map((row) => {
			const domain = {
				...graphDomainFromCanonical(row),
				projectionEpoch,
				projectionRepairEpoch: repairEpoch,
			};
			return {
				op: "upsert_domain" as const,
				id: domain.id,
				orgId: domain.orgId,
				timestamp: Date.now(),
				payload: domain,
			};
		}),
		writer,
	);
}

export async function projectFactRepairPage(
	writer: GraphWriter,
	rows: Array<typeof memoryFacts.$inferSelect>,
	projectionEpoch: string,
	repairEpoch: string,
): Promise<void> {
	const facts = rows.map((row) => ({
		...graphFactFromCanonical(row),
		projectionEpoch,
		projectionRepairEpoch: repairEpoch,
	}));
	if (writer.upsertFacts) {
		await writer.upsertFacts(facts);
		return;
	}
	await requireSuccessfulBatch(
		facts.map((fact) => ({
			op: "upsert_fact",
			id: fact.id,
			orgId: fact.orgId,
			timestamp: Date.now(),
			payload: fact,
		})),
		writer,
	);
}

export async function projectEdgeRepairPage(
	writer: GraphWriter,
	rows: Array<typeof memoryEdges.$inferSelect & { organizationId: string }>,
	projectionEpoch: string,
	repairEpoch: string,
): Promise<void> {
	const edges = rows.map((row) => ({
		...graphEdgeFromCanonical(row),
		projectionEpoch,
		projectionRepairEpoch: repairEpoch,
	}));
	if (writer.upsertEdges) {
		await writer.upsertEdges(edges);
		return;
	}
	await requireSuccessfulBatch(
		edges.map((edge) => ({
			op: "upsert_edge",
			id: edge.id,
			orgId: edge.orgId,
			timestamp: Date.now(),
			payload: edge,
		})),
		writer,
	);
}

export function attachProjectionEpochs(
	event: SyncEvent,
	projectionEpoch: string,
	repairEpoch: string,
): SyncEvent {
	if (!event.payload || typeof event.payload !== "object") return event;
	return stampSyncEvent(event, {
		projectionEpoch,
		projectionRepairEpoch: repairEpoch,
	});
}
