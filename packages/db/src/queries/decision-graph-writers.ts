import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DecisionGraphNode } from "@tedix/api-contract/schemas/decision-graph";
import { agentDecisionReviewIds } from "@tedix/api-contract/utils/agent-decision-journal";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { and, eq, getColumns, inArray, isNotNull } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, anyIds } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { learningInteractionEvents } from "../schema/learning-feedback";
import { memoryEntities } from "../schema/memory-entities";
import type { MemoryFact } from "../schema/memory-facts";
import { organizationMembers } from "../schema/organization-members";
import { organizationSecrets } from "../schema/organization-secrets";
import {
	workInteractions,
	workInteractionStoredColumns,
	workInteractionResponses,
	type WorkInteraction,
} from "../schema/work-interactions";
import {
	workItemComments,
	workItems,
	workItemStoredColumns,
	type WorkItem,
	type NewWorkItemRelation,
} from "../schema/work-items";
import {
	DECISION_EDGE_UPSERT_LIMIT,
	type DecisionEdgeInput,
	upsertDecisionEdges,
} from "./decision-edges";

function skipped(source: string) {
	// Source text and database errors can contain credential material.
	console.warn("[decision-graph] edge write skipped", { source });
}

export async function writeDecisionEdgesBestEffort(
	db: DbQueryClient,
	orgId: string,
	edges: readonly DecisionEdgeInput[],
) {
	for (
		let offset = 0;
		offset < edges.length;
		offset += DECISION_EDGE_UPSERT_LIMIT
	) {
		try {
			await upsertDecisionEdges(
				db,
				orgId,
				edges.slice(offset, offset + DECISION_EDGE_UPSERT_LIMIT),
			);
		} catch {
			skipped(edges[offset]!.source);
		}
	}
}

export async function recordWorkRelationEdges(
	db: DbQueryClient,
	orgId: string,
	relations: readonly NewWorkItemRelation[],
) {
	await writeDecisionEdgesBestEffort(
		db,
		orgId,
		relations.flatMap((relation) =>
			relation.orgId === orgId &&
			(relation.relationType === "blocks" ||
				relation.relationType === "supersedes")
				? [
						{
							kind: relation.relationType,
							from: { kind: "work_item" as const, id: relation.fromWorkItemId },
							to: { kind: "work_item" as const, id: relation.toWorkItemId },
							source: "work_link",
							evidenceRef: `work-relation:${relation.id}`,
							note:
								relation.relationType === "blocks"
									? "Waiting Work"
									: "Replaced Work",
							occurredAt: relation.createdAt,
						},
					]
				: [],
		),
	);
}

export async function recordPersistedCardCreationEdges(
	db: DbQueryClient,
	orgId: string,
	cardId: string,
) {
	try {
		const interactions = coreTable(db, workInteractions);
		const [card] = await db
			.select(
				coreStore(db) === "d1"
					? workInteractionStoredColumns
					: getColumns(interactions),
			)
			.from(interactions)
			.where(and(eq(interactions.orgId, orgId), eq(interactions.id, cardId)))
			.limit(1);
		if (card) await recordCardCreationEdges(db, card);
	} catch {
		skipped("deck_creation");
	}
}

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
		skipped("card_resolution");
	}
}

const record = (
	value: JsonValue | undefined | null,
): Record<string, JsonValue> =>
	value && typeof value === "object" && !Array.isArray(value) ? value : {};
const strings = (value: JsonValue | undefined): string[] =>
	(typeof value === "string" ? [value] : Array.isArray(value) ? value : [])
		.filter((id): id is string => typeof id === "string" && !!id.trim())
		.slice(0, 50);
const label = (text: string) =>
	containsCardSecret([text])
		? "Recorded decision"
		: text.replace(/\s+/g, " ").trim().slice(0, 280);

function named(text: string, name: string | null) {
	if (!name?.trim()) return false;
	const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(
		`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`,
		"iu",
	).test(text);
}

/** Matched people, systems and credentials per table per card. */
const CARD_NAME_MATCH_LIMIT = 50;
/**
 * Names are matched in JavaScript over a bounded, index-ordered window per
 * table instead of an `instr(<card text>, lower(name))` predicate, which read
 * every active row of the organization and bound the whole card text to each
 * of the three reads every card triggered. A window that fills up means the
 * organization outgrew name matching: the name arm is skipped and only the
 * metadata id list still identifies nodes.
 */
export const CARD_NAME_SCAN_LIMIT = 500;
/** Card subject, prompt and Work title bound the name-matching text. */
const CARD_NAME_MATCH_TEXT_LIMIT = 20_000;

/**
 * Union of the metadata id list and, while the candidate window did not
 * overflow, the window rows whose names appear in the card text — ordered by
 * id and capped at CARD_NAME_MATCH_LIMIT like the SQL it replaces.
 */
function cardNameCandidates<
	T extends { id: string | null; name: string | null },
>(window: T[], byIds: T[], text: string): (T & { id: string })[] {
	const merged = new Map<string, T & { id: string }>();
	for (const row of byIds)
		if (row.id) merged.set(row.id, row as T & { id: string });
	if (window.length <= CARD_NAME_SCAN_LIMIT)
		for (const row of window)
			if (row.id && !merged.has(row.id) && named(text, row.name))
				merged.set(row.id, row as T & { id: string });
	return [...merged.values()]
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.slice(0, CARD_NAME_MATCH_LIMIT);
}

export async function recordCardCreationEdges(
	db: DbQueryClient,
	card: Pick<
		WorkInteraction,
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
	work?: WorkItem | void,
) {
	if (card.targetType !== "user" || card.kind === "coordination") return;
	if (!work && card.workItemId) {
		try {
			const items = coreTable(db, workItems);
			[work] = await db
				.select(
					coreStore(db) === "d1" ? workItemStoredColumns : getColumns(items),
				)
				.from(items)
				.where(and(eq(items.orgId, card.orgId), eq(items.id, card.workItemId)))
				.limit(1);
		} catch {
			skipped("deck_creation_work");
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
				note: label(work.title),
			},
		]);
	try {
		const metadata = { ...work?.metadata, ...card.metadata };
		const source = record(metadata.source);
		const ids = [
			...new Set(
				[
					metadata.personId,
					metadata.entityId,
					metadata.systemId,
					metadata.credentialId,
					metadata.connectorId,
					source.personId,
					source.systemId,
					source.credentialId,
				].flatMap(strings),
			),
		].slice(0, 50);
		const text = `${card.subject}\n${card.prompt}\n${work?.title ?? ""}`.slice(
			0,
			CARD_NAME_MATCH_TEXT_LIMIT,
		);
		// One sequential D1 round trip: a bounded, index-ordered candidate
		// window plus the metadata id list per table. The secrets reads select
		// metadata only, never encryptedValue or hint.
		const entities = coreTable(db, memoryEntities);
		const members = coreTable(db, organizationMembers);
		const secrets = coreTable(db, organizationSecrets);
		const [
			entityWindow,
			memberWindow,
			secretWindow,
			entitiesById,
			membersById,
			secretsById,
		] = await db.batch([
			db
				.select({
					id: entities.id,
					name: entities.displayName,
					type: entities.entityType,
				})
				.from(entities)
				.where(
					and(
						eq(entities.organizationId, card.orgId),
						eq(entities.status, "active"),
					),
				)
				.orderBy(entities.id)
				.limit(CARD_NAME_SCAN_LIMIT + 1),
			db
				.select({
					id: members.userId,
					name: members.name,
				})
				.from(members)
				.where(
					and(
						eq(members.organizationId, card.orgId),
						eq(members.status, "active"),
						isNotNull(members.userId),
					),
				)
				.orderBy(members.userId)
				.limit(CARD_NAME_SCAN_LIMIT + 1),
			db
				.select({ id: secrets.id, name: secrets.name })
				.from(secrets)
				.where(eq(secrets.organizationId, card.orgId))
				.orderBy(secrets.name)
				.limit(CARD_NAME_SCAN_LIMIT + 1),
			db
				.select({
					id: entities.id,
					name: entities.displayName,
					type: entities.entityType,
				})
				.from(entities)
				.where(
					and(
						eq(entities.organizationId, card.orgId),
						eq(entities.status, "active"),
						inArray(entities.id, ids),
					),
				)
				.orderBy(entities.id)
				.limit(CARD_NAME_MATCH_LIMIT),
			db
				.select({
					id: members.userId,
					name: members.name,
				})
				.from(members)
				.where(
					and(
						eq(members.organizationId, card.orgId),
						eq(members.status, "active"),
						inArray(members.userId, ids),
					),
				)
				.orderBy(members.userId)
				.limit(CARD_NAME_MATCH_LIMIT),
			db
				.select({ id: secrets.id, name: secrets.name })
				.from(secrets)
				.where(
					and(eq(secrets.organizationId, card.orgId), inArray(secrets.id, ids)),
				)
				.orderBy(secrets.id)
				.limit(CARD_NAME_MATCH_LIMIT),
		]);
		const involved: { node: DecisionGraphNode; name: string }[] = [];
		for (const entity of cardNameCandidates(entityWindow, entitiesById, text)) {
			const kind =
				entity.type === "person"
					? "person"
					: [
								"service",
								"tool",
								"api",
								"repository",
								"product",
								"domain",
						  ].includes(entity.type)
						? "system"
						: null;
			if (kind)
				involved.push({ node: { kind, id: entity.id }, name: entity.name });
		}
		for (const person of cardNameCandidates(memberWindow, membersById, text))
			involved.push({
				node: { kind: "person", id: person.id },
				name: person.name ?? "Person",
			});
		for (const credential of cardNameCandidates(
			secretWindow,
			secretsById,
			text,
		))
			involved.push({
				node: { kind: "credential", id: credential.id },
				name: credential.name,
			});
		await writeDecisionEdgesBestEffort(
			db,
			card.orgId,
			involved.map(({ node, name }) => ({
				...base,
				kind: "involves",
				from,
				to: node,
				note: label(name),
				confidence: ids.includes(node.id) ? 1 : 0.9,
			})),
		);
	} catch {
		skipped("deck_creation_entities");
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
		note: label(p.note),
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
		skipped(`${p.source}_work`);
	}
	await writeDecisionEdgesBestEffort(db, p.orgId, edges);
}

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
			const feed = record(fact.metadata?.learningFeed);
			const evidence = record(feed.evidence);
			const ids = [
				...new Set([
					...strings(feed.evidenceEventIds),
					...(Array.isArray(evidence.sources)
						? evidence.sources.flatMap((s) => strings(record(s).id))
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
				const context = record(event.metadata?.decisionContext);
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
					note: label(fact.content),
					occurredAt,
				}));
			},
		);
		await writeDecisionEdgesBestEffort(db, organizationId, edges);
	} catch {
		skipped("owner_instruction_capture");
	}
}
