import type { DecisionGraphNode } from "@tedix/api-contract/schemas/decision-graph";
import { and, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { learningInteractionEvents } from "../../schema/learning-feedback";
import type { MemoryFact } from "../../schema/memory-facts";
import { workInteractions } from "../../schema/work-interactions";
import { workItemComments, workItems } from "../../schema/work-items";
import type { DecisionEdgeInput } from "../decision-edges";
import {
	warnDecisionEdgeWriteSkipped,
	writeDecisionEdgesBestEffort,
} from "./best-effort";
import { edgeNote, jsonRecord, metadataIds } from "./edge-inputs";

export async function recordOwnerInstructionEdges(
	db: DbQueryClient,
	fact: MemoryFact,
) {
	return recordOwnerInstructionEdgesForFacts(db, fact.organizationId, [fact]);
}

export async function recordOwnerInstructionEdgesForFacts(
	db: DbQueryClient,
	organizationId: string,
	facts: readonly MemoryFact[],
) {
	const eligible = facts.filter(
		(fact) =>
			fact.organizationId === organizationId &&
			fact.reviewStatus === "confirmed" &&
			!fact.archivedAt &&
			!fact.validTo &&
			["decision", "preference"].includes(fact.factType),
	);
	if (!eligible.length) return;
	try {
		const items = coreTable(db, workItems);
		const interactions = coreTable(db, workInteractions);
		const learningEvents = coreTable(db, learningInteractionEvents);
		const comments = coreTable(db, workItemComments);
		const inputs = eligible.map((fact) => {
			const feed = jsonRecord(fact.metadata?.learningFeed);
			const evidence = jsonRecord(feed.evidence);
			const ids = [
				...new Set([
					...metadataIds(feed.evidenceEventIds),
					...(Array.isArray(evidence.sources)
						? evidence.sources.flatMap((s) => metadataIds(jsonRecord(s).id))
						: []),
				]),
			].slice(0, 50);
			return {
				fact,
				feed,
				ids: new Set(ids),
				commentId: fact.source?.match(/^work-comment:([^:]+)$/)?.[1],
			};
		});
		const [events, sourceComments] = await db.batch([
			db
				.select({
					id: learningEvents.id,
					actorId: learningEvents.actorId,
					targetId: learningEvents.targetId,
					targetType: learningEvents.targetType,
					metadata: learningEvents.metadata,
					occurredAt: learningEvents.occurredAt,
				})
				.from(learningEvents)
				.where(
					and(
						eq(learningEvents.organizationId, organizationId),
						eq(learningEvents.actorType, "user"),
						anyIds(db, learningEvents.id, [
							...new Set(inputs.flatMap((input) => [...input.ids])),
						]),
					),
				)
				.orderBy(learningEvents.occurredAt, learningEvents.id),
			db
				.select({
					id: comments.id,
					workItemId: comments.workItemId,
					createdAt: comments.createdAt,
				})
				.from(comments)
				.where(
					and(
						eq(comments.orgId, organizationId),
						eq(comments.authorType, "user"),
						anyIds(
							db,
							comments.id,
							inputs.flatMap((input) => input.commentId ?? []),
						),
					),
				),
		]);
		const commentsById = new Map(
			sourceComments.map((comment) => [comment.id, comment]),
		);
		const captures = inputs.map(({ fact, feed, ids, commentId }) => {
			let occurredAt = fact.createdAt ?? undefined;
			let referencedSubjects = 0;
			const candidates: DecisionGraphNode[] = [];
			const addWork = (id: string) =>
				candidates.push({ kind: "work_item", id });
			const addCard = (id: string) =>
				candidates.push({ kind: "deck_card", id });
			for (const event of events) {
				if (
					!ids.has(event.id) ||
					(typeof feed.ownerUserId === "string" &&
						event.actorId !== feed.ownerUserId)
				)
					continue;
				occurredAt = event.occurredAt;
				if (event.targetId && event.targetType === "work_interaction")
					addCard(event.targetId);
				if (event.targetId && event.targetType === "work_item")
					addWork(event.targetId);
				const context = jsonRecord(event.metadata?.decisionContext);
				if (typeof context.workItemId === "string") addWork(context.workItemId);
				// Only explicit links in a user's quote identify covered subjects.
				const answer =
					typeof event.metadata?.answer === "string"
						? event.metadata.answer.slice(0, 20000)
						: "";
				for (const match of answer.matchAll(
					/(work-item:|\/work\/items\/|work-interaction:|\/work\/interactions\/)([a-zA-Z0-9_-]{1,200})/g,
				)) {
					if (referencedSubjects++ >= 50) break;
					if (match[1] === "work-item:" || match[1] === "/work/items/")
						addWork(match[2]!);
					else addCard(match[2]!);
				}
			}
			const comment = commentId ? commentsById.get(commentId) : undefined;
			if (comment) {
				addWork(comment.workItemId);
				occurredAt = comment.createdAt;
			}
			return { fact, candidates, occurredAt };
		});
		const candidates = captures.flatMap((capture) => capture.candidates);
		const cards = await db
			.select({ id: interactions.id, workItemId: interactions.workItemId })
			.from(interactions)
			.where(
				and(
					eq(interactions.orgId, organizationId),
					eq(interactions.targetType, "user"),
					anyIds(db, interactions.id, [
						...new Set(
							candidates.filter((c) => c.kind === "deck_card").map((c) => c.id),
						),
					]),
				),
			);
		const cardsById = new Map(cards.map((card) => [card.id, card]));
		const works = await db
			.select({ id: items.id })
			.from(items)
			.where(
				and(
					eq(items.orgId, organizationId),
					anyIds(db, items.id, [
						...new Set([
							...candidates
								.filter((c) => c.kind === "work_item")
								.map((c) => c.id),
							...cards.flatMap((card) => card.workItemId ?? []),
						]),
					]),
				),
			);
		const validWorkIds = new Set(works.map((work) => work.id));
		const edges: DecisionEdgeInput[] = captures.flatMap(
			({ fact, candidates, occurredAt }) => {
				const subjects = new Map<string, DecisionGraphNode>();
				for (const candidate of candidates) {
					if (candidate.kind === "work_item") {
						if (validWorkIds.has(candidate.id))
							subjects.set(`work:${candidate.id}`, candidate);
					} else {
						const card = cardsById.get(candidate.id);
						if (!card) continue;
						subjects.set(`card:${candidate.id}`, candidate);
						if (card.workItemId && validWorkIds.has(card.workItemId))
							subjects.set(`work:${card.workItemId}`, {
								kind: "work_item",
								id: card.workItemId,
							});
					}
				}
				return [...subjects.values()].map((from) => ({
					kind: "decided_by",
					from,
					to: { kind: "owner_instruction", id: fact.id },
					source: "owner_instruction_capture",
					evidenceRef: `memory-fact:${fact.id}`,
					note: edgeNote(fact.content),
					occurredAt,
				}));
			},
		);
		await writeDecisionEdgesBestEffort(db, organizationId, edges);
	} catch {
		warnDecisionEdgeWriteSkipped("owner_instruction_capture");
	}
}
