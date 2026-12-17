import type { DecisionGraphLink } from "@tedix/api-contract/schemas/decision-graph";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { decisionEdges as d1DecisionEdges } from "../schema/decision-graph";
import { workItems as d1WorkItems } from "../schema/work-items";
import {
	boundedIds,
	DECISION_EDGE_KINDS,
	EDGE_READ_LIMIT,
	selectEdges,
	toEdge,
} from "./decision-edges";

/** Latest decision or owner instruction any subject was already decided by. */
export async function findPriorDecision(
	db: DbQueryClient,
	orgId: string,
	subjectNodeIds: readonly string[],
): Promise<DecisionGraphLink | null> {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const subjects = boundedIds(subjectNodeIds);
	if (subjects.length === 0) return null;
	const [row] = await selectEdges(db)
		.where(
			and(
				eq(decisionEdges.orgId, orgId),
				anyIds(db, decisionEdges.fromId, subjects),
				inArray(decisionEdges.kind, DECISION_EDGE_KINDS),
			),
		)
		.orderBy(desc(decisionEdges.occurredAt), desc(decisionEdges.confidence))
		.limit(1);
	if (!row) return null;
	const edge = toEdge(row);
	return { node: edge.to, edge };
}

export function buildCardSourceWorkStatement(
	db: DbQueryClient,
	orgId: string,
	cardIds: readonly string[],
) {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const ranked = db.$with("ranked_card_work").as(
		db
			.select({
				cardId: decisionEdges.fromId,
				workId: decisionEdges.toId,
				rank: sql<number>`row_number() over (partition by ${decisionEdges.fromId} order by ${decisionEdges.occurredAt} desc, ${decisionEdges.id})`.as(
					"source_rank",
				),
			})
			.from(decisionEdges)
			.where(
				and(
					eq(decisionEdges.orgId, orgId),
					eq(decisionEdges.fromKind, "deck_card"),
					anyIds(db, decisionEdges.fromId, [...new Set(cardIds)]),
					eq(decisionEdges.kind, "card_from_work"),
					eq(decisionEdges.toKind, "work_item"),
				),
			),
	);
	return db
		.with(ranked)
		.select({ cardId: ranked.cardId, workId: ranked.workId })
		.from(ranked)
		.where(eq(ranked.rank, 1));
}

/** Only same_as establishes duplicate identity; a shared Work is context. */
export async function findDuplicateCards(
	db: DbQueryClient,
	orgId: string,
	cardId: string,
): Promise<string[]> {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const [outgoing, incoming] = await db.batch([
		selectEdges(db)
			.where(
				and(
					eq(decisionEdges.orgId, orgId),
					eq(decisionEdges.fromId, cardId),
					eq(decisionEdges.fromKind, "deck_card"),
					eq(decisionEdges.kind, "same_as"),
				),
			)
			.limit(EDGE_READ_LIMIT),
		selectEdges(db)
			.where(
				and(
					eq(decisionEdges.orgId, orgId),
					eq(decisionEdges.toId, cardId),
					eq(decisionEdges.kind, "same_as"),
					eq(decisionEdges.toKind, "deck_card"),
				),
			)
			.limit(EDGE_READ_LIMIT),
	]);
	const duplicates = new Set<string>();
	for (const row of outgoing) duplicates.add(row.toId);
	for (const row of incoming) duplicates.add(row.fromId);
	duplicates.delete(cardId);
	return [...duplicates].sort();
}

export async function countBlockedFrom(
	db: DbQueryClient,
	orgId: string,
	nodeIds: readonly string[],
) {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const workItems = coreTable(db, d1WorkItems);
	const ids = boundedIds(nodeIds);
	if (ids.length === 0) return 0;
	const [row] = await db
		.select({ blocked: sql<number>`count(distinct ${decisionEdges.toId})` })
		.from(decisionEdges)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, decisionEdges.orgId),
				eq(workItems.id, decisionEdges.toId),
			),
		)
		.where(
			and(
				eq(decisionEdges.orgId, orgId),
				anyIds(db, decisionEdges.fromId, ids),
				eq(decisionEdges.kind, "blocks"),
				eq(decisionEdges.toKind, "work_item"),
				notInArray(workItems.disposition, ["completed", "cancelled"]),
			),
		)
		.limit(1);
	return Number(row?.blocked ?? 0);
}

/**
 * Which of these Work ids are completed or cancelled. The graph walk asks
 * this of the core store, the canonical record, instead of trusting graph-side Work state.
 */
export async function terminalWorkItemIds(
	db: DbQueryClient,
	orgId: string,
	ids: readonly string[],
): Promise<Set<string>> {
	const workItems = coreTable(db, d1WorkItems);
	const terminal = new Set<string>();
	if (!ids.length) return terminal;
	const rows = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				anyIds(db, workItems.id, ids),
				inArray(workItems.disposition, ["completed", "cancelled"]),
			),
		);
	for (const row of rows) terminal.add(row.id);
	return terminal;
}
