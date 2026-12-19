import type { DbClient } from "@tedix/db/client";
import {
	readGraphDomainBackfillPage,
	readGraphEdgeBackfillPage,
	readGraphFactBackfillPage,
} from "@tedix/db/queries/graph-projection/hydration";
import type {
	GraphProjectionEntityKind,
	GraphProjectionOutboxEvent,
	GraphProjectionRepairPhase,
} from "@tedix/db/schema/graph-projection";
import type { memoryEdges } from "@tedix/db/schema/memory-edges";
import type { memoryFacts } from "@tedix/db/schema/memory-facts";
import type { GraphWriter } from "../integrations/graph-db/graph-writer";
import { processProjectionBatch } from "../integrations/graph-db/projection-batch";
import type { GraphDecision, SyncEvent } from "../integrations/graph-db/types";
import {
	graphDomainFromCanonical,
	graphEdgeFromCanonical,
	graphFactFromCanonical,
} from "./graph-canonical-mapping";
import {
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING,
	nextRepairPhase,
	readManagedRepairEventPage,
} from "./graph-repair-events";

const DEFAULT_REPAIR_PAGE_SIZE = 100;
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
const GRAPH_PROJECTION_DECISION_PREDECESSOR_PAGE_SIZE = 50;
export const GRAPH_PROJECTION_SYNC_D1_QUERY_CEILING =
	GRAPH_PROJECTION_REPAIR_D1_QUERY_CEILING +
	GRAPH_PROJECTION_POST_REPAIR_DRAIN_D1_QUERY_CEILING;

export class GraphProjectionRepairQueryBudgetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GraphProjectionRepairQueryBudgetError";
	}
}

/**
 * Every baseline-repair phase reads a complete canonical page with one
 * set-based Drizzle SELECT. Keeping the bound explicit makes future page-reader
 * changes fail review/tests instead of silently eroding the invocation budget.
 */
const GRAPH_PROJECTION_REPAIR_PAGE_D1_QUERY_UPPER_BOUND = 1;

export type GraphProjectionRepairCheckpoint = {
	phase: GraphProjectionRepairPhase;
	cursor: string | null;
};

export type GraphProjectionRepairResult = {
	checkpoint: GraphProjectionRepairCheckpoint;
	pagesProcessed: number;
	domainsProjected: number;
	factsProjected: number;
	edgesProjected: number;
	projectedByKind: Partial<Record<GraphProjectionEntityKind, number>>;
	canonicalD1QueriesUsed: number;
	stoppedReason: "query_budget" | "max_pages" | null;
};

async function requireSuccessfulBatch(
	events: SyncEvent[],
	writer: GraphWriter,
): Promise<void> {
	await processProjectionBatch(events, writer);
}

async function projectFactRepairPage(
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

async function projectEdgeRepairPage(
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

const REPAIR_PHASE_ENTITY_KIND = {
	tedis: "tedi",
	decisions: "decision",
	decision_predecessors: "decision",
	knowledge_entries: "knowledge_entry",
	skills: "skill",
	tedi_expertise: "tedi_expertise",
	capabilities: "capability",
	capability_links: "capability_link",
	entities: "entity",
	entity_resolutions: "entity_resolution",
	projects: "project",
	work_items: "work_item",
	work_item_sources: "work_item_source",
} as const satisfies Record<
	Exclude<
		GraphProjectionRepairPhase,
		"domains" | "facts" | "edges" | "sweep" | "complete"
	>,
	GraphProjectionEntityKind
>;

export function syntheticRepairEvent(input: {
	organizationId: string;
	entityKind: GraphProjectionEntityKind;
	entityId: string;
	repairEpoch: string;
}): GraphProjectionOutboxEvent {
	return {
		sequence: 0,
		eventId: `repair:${input.repairEpoch}:${input.entityKind}:${input.entityId}`,
		organizationId: input.organizationId,
		entityKind: input.entityKind,
		entityId: input.entityId,
		operation: "upsert",
		payload: null,
		schemaVersion: 1,
		attemptCount: 0,
		nextAttemptAt: null,
		lastError: null,
		poisonedAt: null,
		createdAt: new Date().toISOString(),
	};
}

function attachProjectionEpochs(
	event: SyncEvent,
	projectionEpoch: string,
	repairEpoch: string,
): SyncEvent {
	if (!event.payload || typeof event.payload !== "object") return event;
	return {
		...event,
		payload: {
			...event.payload,
			projectionEpoch,
			projectionRepairEpoch: repairEpoch,
		} as SyncEvent["payload"],
	};
}

/**
 * Run a bounded, full-manifest baseline repair. Every successful page invokes
 * `onCheckpoint` before the next page so a Worker timeout can only replay one
 * idempotent page. The final sweep removes managed Neo4j rows that were not
 * stamped by this repair epoch; only then may the checkpoint become complete.
 */
export async function repairGraphProjectionCore(input: {
	db: DbClient;
	writer: GraphWriter;
	organizationId: string;
	projectionEpoch: string;
	repairEpoch: string;
	checkpoint?: GraphProjectionRepairCheckpoint;
	pageSize?: number;
	maxPages?: number;
	d1QueryBudget?: number;
	beforePage?: (checkpoint: GraphProjectionRepairCheckpoint) => Promise<void>;
	onCheckpoint?: (checkpoint: GraphProjectionRepairCheckpoint) => Promise<void>;
	sweepRepair: (repairEpoch: string) => Promise<void>;
}): Promise<GraphProjectionRepairResult> {
	let checkpoint: GraphProjectionRepairCheckpoint = input.checkpoint ?? {
		phase: "domains",
		cursor: null,
	};
	const pageSize = Math.max(
		1,
		Math.min(500, Math.trunc(input.pageSize ?? DEFAULT_REPAIR_PAGE_SIZE)),
	);
	const maxPages = Math.max(
		1,
		Math.min(
			GRAPH_PROJECTION_REPAIR_MAX_PAGES,
			Math.trunc(input.maxPages ?? 10),
		),
	);
	const d1QueryBudget = Math.max(
		1,
		Math.min(
			GRAPH_PROJECTION_REPAIR_D1_QUERY_BUDGET,
			Math.trunc(
				input.d1QueryBudget ?? GRAPH_PROJECTION_REPAIR_D1_QUERY_BUDGET,
			),
		),
	);
	let pagesProcessed = 0;
	let domainsProjected = 0;
	let factsProjected = 0;
	let edgesProjected = 0;
	let d1QueriesUsed = 0;
	let stoppedForQueryBudget = false;
	const projectedByKind: Partial<Record<GraphProjectionEntityKind, number>> =
		{};

	while (checkpoint.phase !== "complete" && pagesProcessed < maxPages) {
		if (checkpoint.phase === "domains") {
			if (d1QueriesUsed >= d1QueryBudget) {
				stoppedForQueryBudget = true;
				break;
			}
			d1QueriesUsed++;
			const page = await readGraphDomainBackfillPage(
				input.db,
				input.organizationId,
				{ afterId: checkpoint.cursor ?? undefined, limit: pageSize },
			);
			await input.beforePage?.(checkpoint);
			await requireSuccessfulBatch(
				page.rows.map((row) => {
					const domain = {
						...graphDomainFromCanonical(row),
						projectionEpoch: input.projectionEpoch,
						projectionRepairEpoch: input.repairEpoch,
					};
					return {
						op: "upsert_domain" as const,
						id: domain.id,
						orgId: domain.orgId,
						timestamp: Date.now(),
						payload: domain,
					};
				}),
				input.writer,
			);
			domainsProjected += page.rows.length;
			projectedByKind.domain = (projectedByKind.domain ?? 0) + page.rows.length;
			checkpoint = page.done
				? { phase: nextRepairPhase("domains"), cursor: null }
				: { phase: "domains", cursor: page.nextCursor };
		} else if (checkpoint.phase === "facts") {
			if (d1QueriesUsed >= d1QueryBudget) {
				stoppedForQueryBudget = true;
				break;
			}
			d1QueriesUsed++;
			const page = await readGraphFactBackfillPage(
				input.db,
				input.organizationId,
				{ afterId: checkpoint.cursor ?? undefined, limit: pageSize },
			);
			await input.beforePage?.(checkpoint);
			await projectFactRepairPage(
				input.writer,
				page.rows,
				input.projectionEpoch,
				input.repairEpoch,
			);
			factsProjected += page.rows.length;
			projectedByKind.fact = (projectedByKind.fact ?? 0) + page.rows.length;
			checkpoint = page.done
				? { phase: nextRepairPhase("facts"), cursor: null }
				: { phase: "facts", cursor: page.nextCursor };
		} else if (checkpoint.phase === "edges") {
			if (d1QueriesUsed >= d1QueryBudget) {
				stoppedForQueryBudget = true;
				break;
			}
			d1QueriesUsed++;
			const page = await readGraphEdgeBackfillPage(
				input.db,
				input.organizationId,
				{ afterId: checkpoint.cursor ?? undefined, limit: pageSize },
			);
			await input.beforePage?.(checkpoint);
			await projectEdgeRepairPage(
				input.writer,
				page.rows,
				input.projectionEpoch,
				input.repairEpoch,
			);
			edgesProjected += page.rows.length;
			projectedByKind.edge = (projectedByKind.edge ?? 0) + page.rows.length;
			checkpoint = page.done
				? { phase: nextRepairPhase("edges"), cursor: null }
				: { phase: "edges", cursor: page.nextCursor };
		} else if (checkpoint.phase === "sweep") {
			await input.beforePage?.(checkpoint);
			try {
				await input.sweepRepair(input.repairEpoch);
			} catch (error) {
				if (error instanceof GraphProjectionRepairQueryBudgetError) {
					stoppedForQueryBudget = true;
					break;
				}
				throw error;
			}
			checkpoint = { phase: "complete", cursor: null };
		} else if (checkpoint.phase === "decision_predecessors") {
			if (
				d1QueryBudget - d1QueriesUsed <
				GRAPH_PROJECTION_REPAIR_PAGE_D1_QUERY_UPPER_BOUND
			) {
				stoppedForQueryBudget = true;
				break;
			}
			d1QueriesUsed += GRAPH_PROJECTION_REPAIR_PAGE_D1_QUERY_UPPER_BOUND;
			const page = await readManagedRepairEventPage(
				{
					db: input.db,
					organizationId: input.organizationId,
					repairEpoch: input.repairEpoch,
					phase: "decision_predecessors",
					afterId: checkpoint.cursor,
					limit: Math.min(
						pageSize,
						GRAPH_PROJECTION_DECISION_PREDECESSOR_PAGE_SIZE,
					),
				},
				syntheticRepairEvent,
			);
			const decisions: GraphDecision[] = page.events.map((event) => {
				if (event.op !== "upsert_decision" || !event.payload) {
					throw new Error(
						`Decision predecessor repair could not hydrate ${event.id}`,
					);
				}
				return {
					...(event.payload as GraphDecision),
					projectionEpoch: input.projectionEpoch,
					projectionRepairEpoch: input.repairEpoch,
				};
			});
			await input.beforePage?.(checkpoint);
			if (input.writer.rebuildDecisionPredecessors) {
				await input.writer.rebuildDecisionPredecessors(decisions);
			} else {
				for (const decision of decisions) {
					await input.writer.upsertDecision(decision);
				}
			}
			checkpoint = page.done
				? { phase: nextRepairPhase("decision_predecessors"), cursor: null }
				: { phase: "decision_predecessors", cursor: page.nextCursor };
		} else {
			const phase = checkpoint.phase;
			const entityKind = REPAIR_PHASE_ENTITY_KIND[phase];
			if (
				d1QueryBudget - d1QueriesUsed <
				GRAPH_PROJECTION_REPAIR_PAGE_D1_QUERY_UPPER_BOUND
			) {
				stoppedForQueryBudget = true;
				break;
			}
			d1QueriesUsed += GRAPH_PROJECTION_REPAIR_PAGE_D1_QUERY_UPPER_BOUND;
			const page = await readManagedRepairEventPage(
				{
					db: input.db,
					organizationId: input.organizationId,
					repairEpoch: input.repairEpoch,
					phase,
					afterId: checkpoint.cursor,
					limit: pageSize,
				},
				syntheticRepairEvent,
			);
			const events = page.events.map((event) =>
				attachProjectionEpochs(event, input.projectionEpoch, input.repairEpoch),
			);
			await input.beforePage?.(checkpoint);
			if (phase === "decisions" && input.writer.upsertDecisionContexts) {
				await processProjectionBatch(events, input.writer, {
					deferDecisionPredecessors: true,
				});
			} else {
				await requireSuccessfulBatch(events, input.writer);
			}
			projectedByKind[entityKind] =
				(projectedByKind[entityKind] ?? 0) + page.events.length;
			checkpoint = page.done
				? { phase: nextRepairPhase(phase), cursor: null }
				: { phase, cursor: page.nextCursor };
		}
		pagesProcessed++;
		await input.onCheckpoint?.(checkpoint);
	}

	return {
		checkpoint,
		pagesProcessed,
		domainsProjected,
		factsProjected,
		edgesProjected,
		projectedByKind,
		canonicalD1QueriesUsed: d1QueriesUsed,
		stoppedReason:
			checkpoint.phase === "complete"
				? null
				: stoppedForQueryBudget
					? "query_budget"
					: "max_pages",
	};
}
