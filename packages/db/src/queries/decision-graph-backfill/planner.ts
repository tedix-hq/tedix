import {
	DECISION_GRAPH_BACKFILL_PHASES,
	DecisionGraphBackfillCursorSchema,
	type DecisionGraphBackfillCursor,
} from "@tedix/api-contract/schemas/decision-graph-backfill";
import type { DbQueryClient } from "../../query-client";
import type { DecisionEdgeInput } from "../decision-edges";
import { readBackfillSources, readBackfillSuccessorIds } from "./sources";

const DECISION_GRAPH_BACKFILL_BATCH_SIZE = 50;

export async function planDecisionGraphBackfillPage(
	db: DbQueryClient,
	organizationId: string,
	input: { cursor?: DecisionGraphBackfillCursor | null; limit?: number },
) {
	const cursor = input.cursor
		? DecisionGraphBackfillCursorSchema.parse(input.cursor)
		: { organizationId, phase: "cards" as const, afterId: "" };
	if (cursor.organizationId !== organizationId)
		throw new Error("Backfill cursor belongs to another organization");
	const limit = input.limit ?? DECISION_GRAPH_BACKFILL_BATCH_SIZE;
	if (!Number.isInteger(limit) || limit < 1 || limit > 50)
		throw new Error("Backfill page limit must be within 1..50");

	const rows = await readBackfillSources(db, cursor, limit);
	const edges: DecisionEdgeInput[] = [];
	const add = (
		row: (typeof rows)[number],
		kind: DecisionEdgeInput["kind"],
		fromKind: DecisionEdgeInput["from"]["kind"],
		fromId: string | null,
		toKind: DecisionEdgeInput["to"]["kind"],
		toId: string | null,
		note: string,
	) => {
		if (!fromId || !toId || (fromKind === toKind && fromId === toId)) return;
		edges.push({
			kind,
			from: { kind: fromKind, id: fromId },
			to: { kind: toKind, id: toId },
			source: "backfill",
			confidence: 1,
			evidenceRef: `${cursor.phase}:${row.id}`,
			note,
			occurredAt: row.at,
		});
	};
	const successors = new Map<string, { id: string; duplicate: boolean }>();
	if (cursor.phase === "cards") {
		for (const row of rows) {
			let metadata;
			try {
				metadata = row.data ? JSON.parse(row.data) : {};
			} catch {
				metadata = {};
			}
			const curation = metadata?.curation;
			if (typeof curation?.successorId === "string" && curation.successorId)
				successors.set(row.id, {
					id: curation.successorId,
					duplicate: curation.retirement?.reason === "duplicate",
				});
		}
	}
	const ids = [...new Set([...successors.values()].map((s) => s.id))];
	const validSuccessors = await readBackfillSuccessorIds(
		db,
		organizationId,
		ids,
	);
	for (const row of rows) {
		switch (cursor.phase) {
			case "cards": {
				add(
					row,
					"card_from_work",
					"deck_card",
					row.subjectId,
					"work_item",
					row.targetId,
					"Source Work item",
				);
				add(
					row,
					"involves",
					"deck_card",
					row.subjectId,
					"person",
					row.extraId,
					"Asked person",
				);
				const next = successors.get(row.id);
				if (next && validSuccessors.has(next.id)) {
					add(
						row,
						"supersedes",
						"deck_card",
						next.id,
						"deck_card",
						row.id,
						"Replacement card",
					);
					if (next.duplicate)
						add(
							row,
							"same_as",
							"deck_card",
							row.id,
							"deck_card",
							next.id,
							"Merged duplicate",
						);
				}
				break;
			}
			case "responses":
			case "approvals":
			case "tedi_approvals": {
				const cardId =
					cursor.phase === "approvals"
						? `work-approval:${row.subjectId}`
						: cursor.phase === "tedi_approvals"
							? `approval:${row.subjectId}`
							: row.subjectId;
				add(
					row,
					"card_answers",
					"deck_card",
					cardId,
					"decision",
					row.id,
					"Recorded answer",
				);
				add(
					row,
					"decided_by",
					"work_item",
					row.targetId,
					"decision",
					row.id,
					"Recorded decision",
				);
				break;
			}
			case "decisions":
				add(
					row,
					"decided_by",
					"work_item",
					row.subjectId,
					"decision",
					row.id,
					"Recorded decision",
				);
				break;
			case "work_items":
			case "comments":
				add(
					row,
					"involves",
					"work_item",
					row.subjectId,
					"person",
					row.targetId,
					"Work participant",
				);
				break;
			case "relations":
				add(
					row,
					"blocks",
					"work_item",
					row.subjectId,
					"work_item",
					row.targetId,
					"Blocked Work item",
				);
				break;
			case "instructions":
				add(
					row,
					"decided_by",
					"work_item",
					row.subjectId,
					row.targetId === "decision" ? "decision" : "owner_instruction",
					row.id,
					"Captured owner instruction",
				);
				break;
			case "evidence":
				add(
					row,
					"evidence",
					"work_item",
					row.subjectId,
					row.extraId === "output" ? "output" : "work_item",
					row.targetId,
					"Linked evidence",
				);
				break;
		}
	}
	const unique = [
		...new Map(
			edges.map((e) => [JSON.stringify([e.from, e.kind, e.to]), e]),
		).values(),
	];
	const nextPhase =
		DECISION_GRAPH_BACKFILL_PHASES[
			DECISION_GRAPH_BACKFILL_PHASES.indexOf(cursor.phase) + 1
		];
	const nextCursor: DecisionGraphBackfillCursor | null =
		rows.length === limit
			? { ...cursor, afterId: rows.at(-1)!.id }
			: nextPhase
				? { organizationId, phase: nextPhase, afterId: "" }
				: null;
	return { scanned: rows.length, edges: unique, nextCursor };
}
