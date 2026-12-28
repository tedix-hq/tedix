import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { agentDecisionReviewIds } from "@tedix/api-contract/utils/agent-decision-journal";
import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	warnDecisionEdgeWriteSkipped,
	writeDecisionEdgesBestEffort,
} from "./best-effort";
import { findCardInvolvement } from "./card-involvement";
import { edgeNote } from "./edge-inputs";

export async function recordPersistedCardCreationEdges(
	db: DbQueryClient,
	orgId: string,
	cardId: string,
) {
	try {
		const interactions = workInteractions;
		const [card] = await db
			.select()
			.from(interactions)
			.where(and(eq(interactions.orgId, orgId), eq(interactions.id, cardId)))
			.limit(1);
		if (card) await recordCardCreationEdges(db, card);
	} catch {
		warnDecisionEdgeWriteSkipped("deck_creation");
	}
}

export async function recordCardCreationEdges(
	db: DbQueryClient,
	card: Pick<
		typeof workInteractions.$inferSelect,
		| "targetType"
		| "kind"
		| "id"
		| "orgId"
		| "workItemId"
		| "subject"
		| "prompt"
		| "createdAt"
		| "metadata"
	>,
	work?: Pick<
		typeof workItems.$inferSelect,
		"id" | "title" | "metadata"
	> | void,
) {
	if (card.targetType !== "user" || card.kind === "coordination") return;
	if (!work && card.workItemId) {
		try {
			const items = workItems;
			[work] = await db
				.select({ id: items.id, title: items.title, metadata: items.metadata })
				.from(items)
				.where(and(eq(items.orgId, card.orgId), eq(items.id, card.workItemId)))
				.limit(1);
		} catch {
			warnDecisionEdgeWriteSkipped("deck_creation_work");
		}
	}
	const from = { kind: "deck_card" as const, id: card.id };
	const base = {
		source: "deck_creation",
		occurredAt: card.createdAt,
		evidenceRef: /^(approval|work-approval):/.test(card.id)
			? card.id
			: `work-interaction:${card.id}`,
	};
	// A decision review is filed under a Work Item only for context; linking
	// it would let that Work's state and cards judge the review.
	if (work && !agentDecisionReviewIds(card.metadata))
		await writeDecisionEdgesBestEffort(db, card.orgId, [
			{
				...base,
				kind: "card_from_work",
				from,
				to: { kind: "work_item", id: work.id },
				note: edgeNote(work.title),
			},
		]);
	try {
		const involved = await findCardInvolvement(db, card, work);
		await writeDecisionEdgesBestEffort(
			db,
			card.orgId,
			involved.map(({ node, name, confidence }) => ({
				...base,
				kind: "involves",
				from,
				to: node,
				note: edgeNote(name),
				confidence,
			})),
		);
	} catch {
		warnDecisionEdgeWriteSkipped("deck_creation_entities");
	}
}
