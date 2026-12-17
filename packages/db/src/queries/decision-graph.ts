import {
	DECISION_GRAPH_MAX_HOPS,
	type DecisionContext,
	type DecisionGraphChainStep,
	type DecisionGraphNode,
} from "@tedix/api-contract/schemas/decision-graph";
import { and, desc, eq, inArray } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { decisionEdges as d1DecisionEdges } from "../schema/decision-graph";
import { workItems as d1WorkItems } from "../schema/work-items";
import {
	countBlockedFrom,
	findDuplicateCards,
	findPriorDecision,
} from "./decision-duplicates";
import {
	boundedIds,
	CHAIN_EDGE_KINDS,
	EDGE_READ_LIMIT,
	FRONTIER_LIMIT,
	selectEdges,
	toEdge,
} from "./decision-edges";

export type GetDecisionContextOptions = { maxHops?: number };

/**
 * Everything the Deck needs to explain or retire a card: the outward chain
 * (Work, decisions, evidence, people, systems), the latest prior decision,
 * a newer replacing card, duplicates and how many items wait on it.
 */
export async function getDecisionContext(
	db: DbQueryClient,
	orgId: string,
	cardId: string,
	options: GetDecisionContextOptions = {},
): Promise<DecisionContext> {
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const workItems = coreTable(db, d1WorkItems);
	const maxHops = Math.max(
		1,
		Math.min(
			DECISION_GRAPH_MAX_HOPS,
			Math.trunc(options.maxHops ?? DECISION_GRAPH_MAX_HOPS),
		),
	);
	const chain: DecisionGraphChainStep[] = [];
	const seen = new Set<string>([`deck_card:${cardId}`]);
	let frontier: DecisionGraphNode[] = [{ kind: "deck_card", id: cardId }];

	for (let hop = 1; hop <= maxHops && frontier.length > 0; hop += 1) {
		const ids = boundedIds(frontier.map((node) => node.id));
		const kindsById = new Map<string, Set<string>>();
		for (const node of frontier) {
			const kinds = kindsById.get(node.id) ?? new Set<string>();
			kinds.add(node.kind);
			kindsById.set(node.id, kinds);
		}
		const rows = await selectEdges(db)
			.where(
				and(
					eq(decisionEdges.orgId, orgId),
					anyIds(db, decisionEdges.fromId, ids),
					inArray(decisionEdges.kind, CHAIN_EDGE_KINDS),
				),
			)
			.orderBy(desc(decisionEdges.occurredAt), decisionEdges.id)
			.limit(EDGE_READ_LIMIT);
		const next: DecisionGraphNode[] = [];
		for (const row of rows) {
			if (!kindsById.get(row.fromId)?.has(row.fromKind)) continue;
			const edge = toEdge(row);
			const key = `${edge.to.kind}:${edge.to.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			chain.push({ node: edge.to, edge, hop });
			next.push(edge.to);
		}
		frontier = next;
	}

	const backfilledWork = chain.filter(
		(step) =>
			step.edge.kind === "card_from_work" && step.edge.source === "backfill",
	);
	const workIds = boundedIds(backfilledWork.map((step) => step.node.id));
	if (workIds.length) {
		const titles = new Map(
			(
				await db
					.select({ id: workItems.id, title: workItems.title })
					.from(workItems)
					.where(
						and(eq(workItems.orgId, orgId), anyIds(db, workItems.id, workIds)),
					)
					.limit(FRONTIER_LIMIT)
			).map((row) => [row.id, row.title]),
		);
		for (const step of backfilledWork)
			step.edge.note = titles.get(step.node.id) ?? null;
	}

	const subjects = [
		cardId,
		...chain
			.filter((step) => step.node.kind === "work_item")
			.map((step) => step.node.id),
	];
	const [priorDecision, supersededRows, duplicates, blocksCount] =
		await Promise.all([
			findPriorDecision(db, orgId, [cardId]),
			selectEdges(db)
				.where(
					and(
						eq(decisionEdges.orgId, orgId),
						eq(decisionEdges.toId, cardId),
						eq(decisionEdges.kind, "supersedes"),
						eq(decisionEdges.toKind, "deck_card"),
					),
				)
				.orderBy(desc(decisionEdges.occurredAt))
				.limit(1),
			findDuplicateCards(db, orgId, cardId),
			countBlockedFrom(db, orgId, subjects),
		]);
	const superseding = supersededRows[0] ? toEdge(supersededRows[0]) : null;

	return {
		cardId,
		chain,
		...(priorDecision ? { priorDecision } : {}),
		...(superseding
			? { supersededBy: { node: superseding.from, edge: superseding } }
			: {}),
		duplicates,
		blocksCount,
	};
}
