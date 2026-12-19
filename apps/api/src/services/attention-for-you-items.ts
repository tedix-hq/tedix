import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import type { LearningInteractionEvent } from "@tedix/api-contract/schemas/learning-feedback";
import type {
	ActivityFeedConfig,
	ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	approvalFeedItems,
	decisionFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";
import { sentence } from "@tedix/api-contract/utils/activity-feed-text";
import {
	factoryLearningClass,
	isOpen,
	routeFactoryCard,
} from "@tedix/api-contract/utils/card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import { factoryCardDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import {
	factoryClassStanding,
	factoryStandingSentence,
	stableAuditSample,
} from "@tedix/api-contract/utils/factory-class-autonomy";

export function deckFeedItems(
	cards: readonly DeckCard[],
	deckDestinations: ReadonlyMap<string, string>,
	now: Date,
	timeZone: string,
): ActivityFeedItem[] {
	// A card routed to "feed" stays an update, never something that needs you.
	const deckOnly = (item: ActivityFeedItem) => {
		if (!item.needsAction) return item;
		const destination = deckDestinations.get(item.id.replace(/^decision:/, ""));
		return destination && destination !== "deck"
			? { ...item, needsAction: false }
			: item;
	};
	return [
		...decisionFeedItems(
			cards.flatMap((card) => (card.interaction ? [card.interaction] : [])),
			now,
			timeZone,
		).map(deckOnly),
		...approvalFeedItems(
			cards.flatMap((card) => (card.workApproval ? [card.workApproval] : [])),
			now,
			timeZone,
		).map((item) =>
			deckOnly({
				...item,
				id: item.id.replace(/^approval:/, "work-approval:"),
			}),
		),
		...cards.flatMap((card) =>
			card.runtimeApproval
				? [
						deckOnly({
							id: card.id,
							actor: "Tedix",
							sentence:
								card.runtimeApproval.review.operatorQuestion ||
								card.runtimeApproval.description,
							source: card.source,
							projectId: null,
							workItemId: null,
							tediId: card.runtimeApproval.tediId,
							kind: "approval",
							classId: `approval:${card.runtimeApproval.actionType}`.slice(
								0,
								100,
							),
							importance: "high",
							at: card.runtimeApproval.createdAt,
							dueAt: card.runtimeApproval.expiresAt,
							needsAction: true,
							stalled: false,
							done: false,
							explanation: card.runtimeApproval.description,
							reactions: [],
						}),
					]
				: [],
		),
	];
}

export function todayFeedItems(content?: OsOutputContent): ActivityFeedItem[] {
	if (content?.kind !== "document") return [];
	const table = content.blocks.find(
		(block) =>
			block.type === "table" &&
			block.headers.join("|") === "Project|Receipt|Summary|Source|Time",
	);
	if (table?.type !== "table") return [];

	const items: ActivityFeedItem[] = [];
	for (const [projectId, id, text, source, at] of table.rows) {
		if (
			!projectId ||
			!id ||
			!text ||
			!source?.startsWith("/outputs/") ||
			!at ||
			!Number.isFinite(Date.parse(at))
		)
			continue;
		items.push({
			id: `today-document:${id}`,
			projectId,
			sentence: text,
			source,
			at,
			actor: "Tedix",
			workItemId: null,
			tediId: null,
			kind: "result",
			classId: "document_updated",
			importance: "normal",
			dueAt: null,
			needsAction: false,
			stalled: false,
			done: true,
			explanation: "A saved document was updated today.",
			reactions: [],
		});
	}
	return items;
}

export function projectFactoryFeedCard(input: {
	card: ReviewCard;
	revision: number;
	binding: ActivityFeedConfig["factorySources"][number];
	routing: DecisionDeckConfig["routing"];
	deckConfig: DecisionDeckConfig | null;
	viewerId: string | null;
	events: readonly LearningInteractionEvent[];
	now: Date;
	model: DecisionLearningModel | undefined;
}): { item: ActivityFeedItem; faceSource: DeckCard } {
	const {
		card,
		revision,
		binding,
		routing,
		deckConfig,
		viewerId,
		events,
		now,
		model,
	} = input;
	const id = `factory:${card.outputId}:${card.rowIndex}`;
	const open = isOpen(card);
	// A factory card only asks when the deck app would put it on the Deck.
	const onDeck =
		open && routeFactoryCard(card, routing, now, model).destination === "deck";
	// Earned quiet delivery: an agent-decidable class this person approved
	// unchanged often enough becomes an update; audit samples still ask.
	const quiet =
		!!deckConfig &&
		open &&
		!!viewerId &&
		factoryCardDelivery({
			source: binding.source,
			card,
			events,
			userId: viewerId,
			sample: stableAuditSample(`${viewerId}:${card.key}`),
			policies: deckConfig.classPolicies,
			routing: deckConfig.routing,
		}) === "auto";
	const quietLine =
		quiet && viewerId
			? `${factoryStandingSentence(
					factoryClassStanding({
						source: binding.source,
						type: card.type,
						events,
						userId: viewerId,
						policies: deckConfig?.classPolicies,
						routing: deckConfig?.routing,
					}),
				)}\n`
			: "";
	return {
		faceSource: {
			id,
			kind: "decision",
			label: card.action || card.why,
			project: binding.projectId,
			urgency: "later",
			decision: null,
			source: `/outputs/${card.outputId}`,
			requestedAt: card.runCreatedAt,
			dueAt: null,
			score: 0,
			factory: {
				outputId: card.outputId,
				sourceIndex: card.sourceIndex,
				rowIndex: card.rowIndex,
				revision,
				draft: card.draft,
				why: card.why,
				sourceText: card.sourceText,
			},
		},
		item: {
			id,
			actor: binding.source.label,
			sentence: sentence(
				card.result ||
					`${card.who ? `${card.who}: ` : ""}${card.why || card.sourceText}`,
			),
			source: `/workspace/${binding.source.workspaceId}?workpiece=output:${card.outputId}&pane=workpiece`,
			projectId: binding.projectId,
			workItemId: null,
			tediId: null,
			kind: onDeck && !quiet ? "decision" : "result",
			attachment: { title: card.sheetTitle },
			classId: factoryLearningClass(binding.source.label, card.type),
			importance: "normal",
			at: card.runCreatedAt,
			dueAt: null,
			needsAction: onDeck && !quiet,
			stalled: /^failed/i.test(card.result),
			done: !open,
			explanation: `${quietLine}${card.why}\n${card.sourceText}\nOutput ${card.outputId}, revision ${revision}, row ${card.rowIndex + 1}`,
			reactions: ["more", "why", "mute", "comment", "work"],
		},
	};
}
