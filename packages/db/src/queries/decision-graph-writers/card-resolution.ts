import { and, eq, getColumns } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workInteractions,
	workInteractionStoredColumns,
	workInteractionResponses,
} from "../../schema/work-interactions";
import { workItems } from "../../schema/work-items";
import type { DecisionEdgeInput } from "../decision-edges";
import {
	warnDecisionEdgeWriteSkipped,
	writeDecisionEdgesBestEffort,
} from "./best-effort";
import { edgeNote } from "./edge-inputs";

export async function recordPersistedCardResolutionEdges(
	db: DbQueryClient,
	orgId: string,
	responseId: string,
) {
	try {
		const responses = coreTable(db, workInteractionResponses);
		const interactions = coreTable(db, workInteractions);
		const [response] = await db
			.select()
			.from(responses)
			.where(
				and(
					eq(responses.orgId, orgId),
					eq(responses.id, responseId),
					eq(responses.resolvesRequest, true),
				),
			)
			.limit(1);
		if (!response) return;
		const [card] = await db
			.select(
				coreStore(db) === "d1"
					? workInteractionStoredColumns
					: getColumns(interactions),
			)
			.from(interactions)
			.where(
				and(
					eq(interactions.orgId, orgId),
					eq(interactions.id, response.interactionId),
					eq(interactions.targetType, "user"),
				),
			)
			.limit(1);
		if (card)
			await recordDecisionResolutionEdges(db, {
				orgId,
				cardId: card.id,
				decisionId: response.id,
				workItemId: card.workItemId,
				occurredAt: response.respondedAt,
				source: "card_resolution",
				evidenceRef: `work-interaction-response:${response.id}`,
				note: response.body,
			});
	} catch {
		warnDecisionEdgeWriteSkipped("card_resolution");
	}
}

export async function recordDecisionResolutionEdges(
	db: DbQueryClient,
	p: {
		orgId: string;
		cardId: string;
		decisionId: string;
		workItemId?: string | null;
		occurredAt: string;
		source: string;
		evidenceRef: string;
		note: string;
	},
) {
	const from = { kind: "deck_card" as const, id: p.cardId };
	const to = { kind: "decision" as const, id: p.decisionId };
	const base = {
		source: p.source,
		occurredAt: p.occurredAt,
		evidenceRef: p.evidenceRef,
		note: edgeNote(p.note),
	};
	const edges: DecisionEdgeInput[] = [
		{ ...base, kind: "card_answers", from, to },
		{ ...base, kind: "decided_by", from, to },
	];
	try {
		if (p.workItemId) {
			const items = coreTable(db, workItems);
			const [work] = await db
				.select({ id: items.id })
				.from(items)
				.where(and(eq(items.orgId, p.orgId), eq(items.id, p.workItemId)))
				.limit(1);
			if (work)
				edges.push({
					...base,
					kind: "decided_by",
					from: { kind: "work_item", id: work.id },
					to,
				});
		}
	} catch {
		warnDecisionEdgeWriteSkipped(`${p.source}_work`);
	}
	await writeDecisionEdgesBestEffort(db, p.orgId, edges);
}
