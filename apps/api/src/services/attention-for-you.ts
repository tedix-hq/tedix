import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { timelineItems } from "@tedix/api-contract/utils/feed-story";
import { deckDisplayCard } from "@tedix/api-contract/utils/attention-deck-card";
import { call } from "@orpc/server";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	ActivityFeedConfigSchema,
	type ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import {
	factoryLearningClass,
	isOpen,
	routeFactoryCard,
} from "@tedix/api-contract/utils/card-review";
import {
	workFeedItems,
	resultFeedItems,
	correctionFeedItems,
	decisionFeedItems,
	approvalFeedItems,
	retiredDeckFeedItems,
	deckPipelineFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";
import { sentence } from "@tedix/api-contract/utils/activity-feed-text";
import {
	rankFocusFeed,
	focusSelection,
	FOCUS_HISTORY_SURFACES,
} from "@tedix/api-contract/utils/focus-feed";
import { type BaseContext } from "../rpc/orpc";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import { learningFeedbackContractRouter } from "../rpc/routers/learning-feedback";
import { resolveLearningActor } from "../rpc/routers/learning-feedback-scope";
import {
	factoryClassStanding,
	factoryStandingSentence,
	stableAuditSample,
} from "@tedix/api-contract/utils/factory-class-autonomy";
import { factoryCardDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { userSettingsContractRouter } from "../rpc/routers/user-settings";
import { workItemsContractRouter } from "../rpc/routers/work-items";
import { internalDecisionFeed } from "./internal-decision-feed";
import { requireOrgId } from "../rpc/org-scope";
import {
	appManifest,
	deckConfigWithReviewSources,
	factoryAutonomyHistory,
	factoryCards,
	loadConfiguredDeckProjection,
	workAppInventory,
	type ViewInput,
} from "./attention-projection";

/** Ranking and budget selection are the same pure functions used in the browser. Reads never log impressions. */
export async function loadForYouProjection(
	context: BaseContext,
	input: ViewInput,
) {
	const apps = await workAppInventory(context);
	const manifest = appManifest(apps, "feed", input.gadgetId);
	const config = ActivityFeedConfigSchema.parse(manifest!.config);
	const deckManifest = appManifest(apps, "deck", undefined, true);
	const deckConfig = deckManifest
		? deckConfigWithReviewSources(
				DecisionDeckConfigSchema.parse(deckManifest.config),
				apps,
			)
		: null;
	const preferenceState = await call(
		userSettingsContractRouter.getPreferences,
		{},
		{ context },
	);
	const timeZone =
		input.timeZone ?? preferenceState.preferences.timezone ?? "UTC";
	const now = new Date();
	const projectIds = config.projects
		.filter((p) => !input.projectId || p.id === input.projectId)
		.map((p) => p.id);
	const sourceIds = [
		...new Set([
			...(config.scope === "organization" ? [input.projectId] : []),
			...projectIds,
		]),
	];
	const incompleteSources: string[] = [];
	const deckDestinations = new Map<string, string>();
	// The Feed's Needs-you must be the same cards the Deck shows: project with
	// the real deck app's config, not a default that routes differently.
	const feedDeckConfig = deckConfig
		? { ...deckConfig, projectId: input.projectId ?? deckConfig.projectId }
		: DecisionDeckConfigSchema.parse({
				version: 1,
				projectId: input.projectId,
			});
	let agentDecisionsFailed = false;
	let pipelineFailed = false;
	const [
		deck,
		preferences,
		history,
		sourcePages,
		factories,
		today,
		handledInternal,
		pipeline,
		retired,
		autonomyHistory,
		agentDecisions,
	] = await Promise.all([
		loadConfiguredDeckProjection(
			context,
			{ ...input, limit: 100 },
			feedDeckConfig,
			apps.spaces,
			"all",
			(route) => deckDestinations.set(route.id, route.destination),
		),
		Promise.resolve(preferenceState),
		call(
			learningFeedbackContractRouter.listInteractions,
			{ scopeKind: "personal", limit: 200, surfaces: FOCUS_HISTORY_SURFACES },
			{ context },
		),
		Promise.all(
			sourceIds.map(async (projectId) => {
				const [activity, attempts] = await Promise.all([
					call(
						workItemsContractRouter.listActivity,
						{ projectId, limit: config.pageSize },
						{ context },
					),
					call(
						workItemsContractRouter.listAttemptProjection,
						{
							projectId,
							limit: config.pageSize,
							outcomes: ["succeeded", "failed", "expired", "cancelled"],
						},
						{ context },
					),
				]);
				return {
					items: [
						...workFeedItems(activity.events, projectId ?? null),
						...resultFeedItems(attempts.data),
					],
					complete: !activity.truncated && !attempts.hasMore,
				};
			}),
		),
		factoryCards(
			context,
			config.factorySources.map((binding) => binding.source),
			now,
			timeZone,
			apps.spaces,
		),
		config.today
			? call(
					osWorkspacesContractRouter.outputs.get,
					{ outputId: config.today.outputId },
					{ context },
				)
			: Promise.resolve(null),
		internalDecisionFeed(context, requireOrgId(context), input.projectId),
		import("./deck-pipeline-status").then(({ loadDeckPipelineStatus }) =>
			import("@tedix/db/queries/decision-learning-config")
				.then(({ getDecisionLearningConfig }) =>
					getDecisionLearningConfig(context.db, requireOrgId(context)),
				)
				.then((config) => loadDeckPipelineStatus(context, config, now))
				.catch((error) => {
					pipelineFailed = true;
					console.error("[feed] deck pipeline status unavailable", {
						exception: safeExceptionTopology(error),
					});
					return undefined;
				}),
		),
		call(
			workInteractionsContractRouter.listInbox,
			{ projectId: input.projectId, limit: 100, states: ["cancelled"] },
			{ context },
		),
		factoryAutonomyHistory(
			context,
			config.factorySources.map((binding) => binding.source),
		),
		import("./agent-decision-journal-reads")
			.then(({ agentDecisionFeed }) =>
				agentDecisionFeed(context, requireOrgId(context), now),
			)
			.catch((error) => {
				agentDecisionsFailed = true;
				console.error("[feed] agent decisions unavailable", {
					exception: safeExceptionTopology(error),
				});
				return [] as ActivityFeedItem[];
			}),
	]);
	// Needs-you is the Deck, not every routed card: a card the deck app routes
	// to "feed" stays an update, never something that needs you.
	const deckOnly = (item: ActivityFeedItem) => {
		if (!item.needsAction) return item;
		const destination = deckDestinations.get(item.id.replace(/^decision:/, ""));
		return destination && destination !== "deck"
			? { ...item, needsAction: false }
			: item;
	};
	const items: ActivityFeedItem[] = [
		...agentDecisions,
		...handledInternal.filter(
			(item) =>
				config.scope === "organization" ||
				(item.projectId !== null && projectIds.includes(item.projectId)),
		),
		...sourcePages.flatMap((page) => page.items),
		...correctionFeedItems(history.events),
		...retiredDeckFeedItems(retired.data, now),
		...deckPipelineFeedItems(pipeline, now),
		...decisionFeedItems(
			deck.cards.flatMap((card) =>
				card.interaction ? [card.interaction] : [],
			),
			now,
			timeZone,
		).map(deckOnly),
		...approvalFeedItems(
			deck.cards.flatMap((card) =>
				card.workApproval ? [card.workApproval] : [],
			),
			now,
			timeZone,
		).map((item) =>
			deckOnly({
				...item,
				id: item.id.replace(/^approval:/, "work-approval:"),
			}),
		),
		...deck.cards.flatMap((card) =>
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
							kind: "approval" as const,
							classId: `approval:${card.runtimeApproval.actionType}`.slice(
								0,
								100,
							),
							importance: "high" as const,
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
	if (today?.currentRevision.content.kind === "document") {
		const table = today.currentRevision.content.blocks.find(
			(block) =>
				block.type === "table" &&
				block.headers.join("|") === "Project|Receipt|Summary|Source|Time",
		);
		if (table?.type === "table")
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
	}
	const faceSources = new Map(deck.cards.map((card) => [card.id, card]));
	const viewer = resolveLearningActor(context);
	for (const { card, revision } of factories.cards) {
		const binding = config.factorySources[card.sourceIndex]!;
		// A factory card only asks when the deck app would put it on the Deck.
		const onDeck =
			isOpen(card) &&
			routeFactoryCard(card, feedDeckConfig.routing, now, deck.model)
				.destination === "deck";
		// Earned quiet delivery: an agent-decidable class this person approved
		// unchanged often enough becomes an update; audit samples still ask.
		const quiet =
			!!deckConfig &&
			isOpen(card) &&
			viewer.actorType === "user" &&
			!!viewer.actorId &&
			factoryCardDelivery({
				source: binding.source,
				card,
				events: autonomyHistory.events,
				userId: viewer.actorId,
				sample: stableAuditSample(`${viewer.actorId}:${card.key}`),
				policies: deckConfig.classPolicies,
				routing: deckConfig.routing,
			}) === "auto";
		const quietLine =
			quiet && viewer.actorId
				? `${factoryStandingSentence(
						factoryClassStanding({
							source: binding.source,
							type: card.type,
							events: autonomyHistory.events,
							userId: viewer.actorId,
							policies: deckConfig?.classPolicies,
							routing: deckConfig?.routing,
						}),
					)}\n`
				: "";
		faceSources.set(`factory:${card.outputId}:${card.rowIndex}`, {
			id: `factory:${card.outputId}:${card.rowIndex}`,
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
		});
		items.push({
			id: `factory:${card.outputId}:${card.rowIndex}`,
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
			done: !isOpen(card),
			explanation: `${quietLine}${card.why}\n${card.sourceText}\nOutput ${card.outputId}, revision ${revision}, row ${card.rowIndex + 1}`,
			reactions: ["more", "why", "mute", "comment", "work"],
		});
	}
	const prefs = preferences.preferences.activityFeed ?? {
		projectIds: [],
		mutedClasses: [],
		preferredClasses: [],
		lastSeenAt: null,
	};
	const all = items.filter(
		(item) => !input.projectId || item.projectId === input.projectId,
	);
	const rankable = all.filter(
		(item) =>
			item.kind !== "work" ||
			item.classId !== "work:work.completed" ||
			!item.done ||
			!all.some(
				(receipt) =>
					receipt.kind === "result" &&
					receipt.done &&
					receipt.workItemId === item.workItemId,
			),
	);
	const ranked = rankFocusFeed(
		rankable,
		config,
		prefs,
		now,
		deck.model,
		history.events,
	);
	const selection = focusSelection(
		ranked,
		history.events,
		now,
		deck.model,
		!!config.today,
		prefs,
	);
	const outcomes = new Set(timelineItems(ranked).map((item) => item.id));
	const shown = [
		...selection.needs,
		...selection.updates.filter((item) => outcomes.has(item.id)),
	];
	const shownIds = new Set(shown.map((item) => item.id));
	const { prepareDeckCardFaces } = await import("./deck-card-face-batch");
	const visibleItems = shown.slice(0, input.limit);
	const displayCards = await prepareDeckCardFaces(
		context,
		visibleItems.flatMap((item) => {
			const card = faceSources.get(item.id.replace(/^decision:/, ""));
			return item.needsAction && card ? [card] : [];
		}),
		deck.model,
	);
	const displays = new Map(displayCards.map((card) => [card.id, card]));
	const visible = visibleItems.map((item) => {
		const display = displays.get(item.id.replace(/^decision:/, ""));
		return display
			? {
					...item,
					sentence: display.label,
					presentation: display.presentation,
					faceText: display.faceText,
					options: deckDisplayCard(display, 0).options,
				}
			: item;
	});
	if (!deck.complete) incompleteSources.push("Decisions");
	if (!factories.complete) incompleteSources.push("a card source");
	if (sourcePages.some((page) => !page.complete))
		incompleteSources.push("project activity");
	if (agentDecisionsFailed) incompleteSources.push("agent decisions");
	if (pipelineFailed) incompleteSources.push("the Decisions sweep");
	return {
		items: visible,
		heldCount: ranked.filter((item) => !shownIds.has(item.id)).length,
		used: selection.used,
		day: selection.day,
		complete: incompleteSources.length === 0,
		incompleteSources,
		observedAt: now.toISOString(),
	};
}
