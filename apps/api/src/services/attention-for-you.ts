import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { deckDisplayCard } from "@tedix/api-contract/utils/attention-deck-card";
import { call } from "@orpc/server";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	ActivityFeedConfigSchema,
	type ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import {
	workFeedItems,
	resultFeedItems,
	correctionFeedItems,
	retiredDeckFeedItems,
	deckPipelineFeedItems,
} from "@tedix/api-contract/utils/activity-feed-items";
import { FOCUS_HISTORY_SURFACES } from "@tedix/api-contract/utils/focus-feed";
import { type BaseContext } from "../rpc/orpc";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import { learningFeedbackContractRouter } from "../rpc/routers/learning-feedback";
import { resolveLearningActor } from "../rpc/routers/learning-feedback-scope";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { userSettingsContractRouter } from "../rpc/routers/user-settings";
import { workItemsContractRouter } from "../rpc/routers/work-items";
import { internalDecisionFeed } from "./internal-decision-feed";
import { requireOrgId } from "../rpc/org-scope";
import {
	appManifest,
	deckConfigWithReviewSources,
	workAppInventory,
} from "./attention-deck-config";
import {
	factoryAutonomyHistory,
	factoryCards,
} from "./attention-factory-cards";
import {
	loadConfiguredDeckProjection,
	type ViewInput,
} from "./attention-projection";
import {
	deckFeedItems,
	projectFactoryFeedCard,
	todayFeedItems,
} from "./attention-for-you-items";
import { rankForYou } from "./attention-for-you-ranking";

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
		...deckFeedItems(deck.cards, deckDestinations, now, timeZone),
		...todayFeedItems(today?.currentRevision.content),
	];
	const faceSources = new Map(deck.cards.map((card) => [card.id, card]));
	const viewer = resolveLearningActor(context);
	for (const { card, revision } of factories.cards) {
		const { item, faceSource } = projectFactoryFeedCard({
			card,
			revision,
			binding: config.factorySources[card.sourceIndex]!,
			routing: feedDeckConfig.routing,
			deckConfig,
			viewerId: viewer.actorType === "user" ? viewer.actorId : null,
			events: autonomyHistory.events,
			now,
			model: deck.model,
		});
		faceSources.set(faceSource.id, faceSource);
		items.push(item);
	}
	const { shown, heldCount, used, day } = rankForYou({
		items,
		projectId: input.projectId,
		config,
		preferences: preferenceState.preferences.activityFeed,
		now,
		model: deck.model,
		history: history.events,
	});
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
		heldCount,
		used,
		day,
		complete: incompleteSources.length === 0,
		incompleteSources,
		observedAt: now.toISOString(),
	};
}
