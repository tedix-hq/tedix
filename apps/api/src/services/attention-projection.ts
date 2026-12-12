import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { timelineItems } from "@tedix/api-contract/utils/feed-story";
import { deckDisplayCard } from "@tedix/api-contract/utils/attention-app-view";
import { call } from "@orpc/server";
import type * as z from "zod";
import {
	AttentionViewInputSchema,
	type DeckCard,
} from "@tedix/api-contract/schemas/attention";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	ActivityFeedConfigSchema,
	type ActivityFeedItem,
} from "@tedix/api-contract/schemas/os-activity-feed";
import {
	projectDeckCards,
	annotateDeckAsk,
	rankDeckCard,
	sortByDecisionFreshness,
	applyDeckPriority,
	type DeckRoutingReceipt,
} from "@tedix/api-contract/utils/deck-projection";
import {
	cardIsDue,
	factoryCardDeadline,
} from "@tedix/api-contract/utils/card-schedule";
import {
	cardSheetsForSource,
	cardsFromSheet,
	factoryLearningClass,
	factorySourcesFromManifest,
	isOpen,
	routeFactoryCard,
	scoredCards,
	type ReviewCard,
} from "@tedix/api-contract/utils/card-review";
import {
	workFeedItems,
	resultFeedItems,
	correctionFeedItems,
	decisionFeedItems,
	approvalFeedItems,
	retiredDeckFeedItems,
	deckPipelineFeedItems,
	sentence,
} from "@tedix/api-contract/utils/activity-feed";
import {
	rankFocusFeed,
	focusSelection,
	FOCUS_HISTORY_SURFACES,
} from "@tedix/api-contract/utils/focus-feed";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import { workApprovalsContractRouter } from "../rpc/routers/work-approvals";
import { tediApprovalsContractRouter } from "../rpc/routers/tedi-approvals";
import {
	learningFeedbackContractRouter,
	resolveLearningActor,
} from "../rpc/routers/learning-feedback";
import {
	factoryClassStanding,
	factoryStandingSentence,
	stableAuditSample,
} from "@tedix/api-contract/utils/factory-class-autonomy";
import { factoryCardDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { readVisibleOutputRevision } from "../rpc/routers/os-output-access";
import { listVisibleWorkspaceSheets } from "../rpc/routers/os-workspace-outputs";
import { userSettingsContractRouter } from "../rpc/routers/user-settings";
import { workItemsContractRouter } from "../rpc/routers/work-items";
import { internalDecisionFeed } from "./internal-decision-feed";
import { requireOrgId } from "../rpc/org-scope";
import { getDecisionLearningAndSweep } from "@tedix/db/queries/decision-learning";
import { getDeckDecisionContexts } from "@tedix/db/queries/decision-graph";
import { listDeckSourceStates } from "@tedix/db/queries/work-items/deck-sweep";
import { withDecisionLearningConfig } from "./decision-learning";
import { agentDecisionReviewIds } from "@tedix/api-contract/utils/agent-decision-journal";
import { deckCardStale } from "@tedix/api-contract/utils/deck-ask";
import { listCardSourceApps } from "@tedix/db/queries/os-workspaces/gadgets";
import { listOsWorkApps } from "@tedix/db/queries/os-workspaces/gadgets";
import { mapGadgetRevision } from "../rpc/routers/os-workspaces-shared";

type ViewInput = z.infer<typeof AttentionViewInputSchema>;

async function workAppInventory(context: BaseContext) {
	const [apps, sourceApps, spaces] = await Promise.all([
		call(
			osWorkspacesContractRouter.gadgets.workApps,
			{ limit: 200 },
			{ context },
		),
		listCardSourceApps(context.db, {
			organizationId: requireOrgId(context),
			limit: 201,
		}),
		call(
			osWorkspacesContractRouter.workspaces.list,
			{ status: "active", limit: 200 },
			{ context },
		),
	]);
	if (apps.truncated || sourceApps.length > 200 || spaces.truncated)
		throw createError(ErrorCodes.CONFLICT, "Work app inventory is incomplete");
	const visible = new Set(spaces.items.map((space) => space.id));
	return {
		...apps,
		spaces,
		// Card review apps need no board navigation to contribute their sources.
		reviewSources: sourceApps.flatMap(({ gadget, revision }) => {
			if (!visible.has(gadget.workspaceId)) return [];
			const binding = factorySourcesFromManifest(JSON.parse(revision.manifest));
			return binding?.path === "sources" ? binding.sources : [];
		}),
	};
}

function deckConfigWithReviewSources(
	config: z.infer<typeof DecisionDeckConfigSchema>,
	apps: Awaited<ReturnType<typeof workAppInventory>>,
) {
	const sources = new Map(
		config.factorySources.map((source) => [
			`${source.workspaceId}:${source.cardSheetPrefix}`,
			source,
		]),
	);
	const discovered = [
		...apps.reviewSources,
		...apps.items.flatMap(({ currentRevision }) => {
			const binding = factorySourcesFromManifest(currentRevision.manifest);
			return binding?.path === "sources" ? binding.sources : [];
		}),
	];
	for (const source of discovered) {
		const key = `${source.workspaceId}:${source.cardSheetPrefix}`;
		const configured = sources.get(key);
		// The Deck's own binding wins, but a copy saved without a writing skill
		// takes the review app's, so Ask for changes works from either app.
		if (!configured) sources.set(key, source);
		else if (!configured.run && source.run)
			sources.set(key, { ...configured, run: source.run });
	}
	if (sources.size > 10)
		throw createError(
			ErrorCodes.CONFLICT,
			"Decisions supports at most 10 card sources",
		);
	return { ...config, factorySources: [...sources.values()] };
}

function appManifest(
	apps: Pick<Awaited<ReturnType<typeof workAppInventory>>, "items">,
	role: "deck" | "feed",
	gadgetId?: string,
	optional = false,
) {
	const candidates = apps.items.filter(
		({ gadget, currentRevision: { manifest } }) =>
			(!gadgetId || gadget.id === gadgetId) &&
			(manifest.navigation?.work === role ||
				(manifest.navigation?.board &&
					manifest.entry ===
						(role === "deck"
							? "tedix:app/decision-deck"
							: "tedix:app/activity-feed"))),
	);
	const editable = candidates.filter(
		(app) => workViewRole(app.currentRevision.manifest) === role,
	);
	if (editable.length === 1)
		return workSourceManifest(editable[0]!.currentRevision.manifest);
	if (optional && candidates.length !== 1) return null;
	if (candidates.length !== 1)
		throw createError(
			candidates.length ? ErrorCodes.CONFLICT : ErrorCodes.NOT_FOUND,
			candidates.length
				? "Choose a Work app with gadgetId"
				: "No visible Work app has that role",
		);
	return workSourceManifest(candidates[0]!.currentRevision.manifest);
}

/** Resolve a designated app as data visible to the verified recipient. */
export async function readRecipientDeckConfig(
	context: BaseContext,
	recipientSubject: string,
	gadgetId: string,
) {
	const rows = await listOsWorkApps(
		context.db,
		requireOrgId(context),
		{ userIds: [recipientSubject] },
		201,
	);
	if (rows.length > 200)
		throw createError(ErrorCodes.CONFLICT, "Work app inventory is incomplete");
	const items = rows
		.filter(({ gadget }) => gadget.id === gadgetId)
		.map(({ gadget, revision }) => ({
			gadget,
			currentRevision: mapGadgetRevision(revision),
		}));
	const manifest = appManifest({ items }, "deck", gadgetId);
	return DecisionDeckConfigSchema.parse(manifest!.config);
}

async function factoryAutonomyHistory(
	context: BaseContext,
	sources: z.infer<typeof DecisionDeckConfigSchema>["factorySources"],
) {
	return sources.some((source) => source.scoring?.agentDecidableClasses.length)
		? call(
				learningFeedbackContractRouter.listInteractions,
				{
					scopeKind: "personal",
					limit: 200,
					surfaces: ["decision_deck", "decision_learning"],
				},
				{ context },
			)
		: { events: [] };
}

async function factoryCards(
	context: BaseContext,
	sources: z.infer<typeof DecisionDeckConfigSchema>["factorySources"],
	now: Date,
	timeZone: string,
	spaces: Awaited<ReturnType<typeof workAppInventory>>["spaces"],
) {
	if (!sources.length)
		return {
			cards: [] as Array<{ card: ReviewCard; revision: number }>,
			complete: true,
		};
	// Match useVisibleCardSources: shared apps may bind other people's workspaces.
	// The caller's active, authorized workspace inventory defines which bindings apply.
	const visible = new Map(spaces.items.map((space) => [space.id, space]));
	let complete = !spaces.truncated;
	const workspaces = [
		...new Set(sources.map((source) => source.workspaceId)),
	].filter((id) => visible.has(id));
	const visibleWorkspaces = workspaces.map((id) => visible.get(id)!);
	const inventories = await listVisibleWorkspaceSheets(
		context,
		visibleWorkspaces,
		200,
	);
	for (const entry of inventories.values()) complete &&= !entry.truncated;
	// Configured sources win when multiple bindings select the same sheet.
	const selected = new Set<string>();
	const groups = await Promise.all(
		sources.flatMap((source, sourceIndex) =>
			cardSheetsForSource(
				source,
				inventories.get(source.workspaceId)?.items ?? [],
			)
				.filter((sheet) => {
					if (selected.has(sheet.id)) return false;
					selected.add(sheet.id);
					return true;
				})
				.map(async (sheet) => {
					const entry = inventories.get(source.workspaceId)!;
					const output = entry.items.find((row) => row.id === sheet.id)!;
					const revision = await readVisibleOutputRevision(
						context,
						output,
						entry.revisions?.get(output.id),
					);
					const body = revision.content;
					if (body.kind !== "sheet")
						throw createError(
							ErrorCodes.CONFLICT,
							"Configured card output is not a sheet",
						);
					const parsed = cardsFromSheet({
						source,
						sourceIndex,
						outputId: sheet.id,
						sheetTitle: sheet.title,
						runCreatedAt: sheet.createdAt,
						body,
					});
					if ("missing" in parsed)
						throw createError(
							ErrorCodes.CONFLICT,
							"Configured card columns are missing",
						);
					return parsed.cards
						.filter((card) => cardIsDue(card, now, timeZone))
						.map((card) => ({
							card,
							revision: revision.revision,
						}));
				}),
		),
	);
	const loaded = groups.flat();
	const kept = new Set(
		scoredCards(
			loaded.map((entry) => entry.card),
			sources,
			now,
		),
	);
	return { cards: loaded.filter((entry) => kept.has(entry.card)), complete };
}

export async function loadDeckProjection(
	context: BaseContext,
	input: ViewInput,
) {
	const inventoryStarted = performance.now();
	// Settings reads do not depend on the app inventory; start them together.
	const basics = deckReadBasics(context);
	basics.catch(() => undefined);
	const apps = await workAppInventory(context);
	const inventoryMs = performance.now() - inventoryStarted;
	const manifest = appManifest(apps, "deck", input.gadgetId);
	const result = await loadConfiguredDeckProjection(
		context,
		input,
		deckConfigWithReviewSources(
			DecisionDeckConfigSchema.parse(manifest!.config),
			apps,
		),
		apps.spaces,
		"deck",
		undefined,
		basics,
	);
	return {
		...result,
		phases: { inventoryMs, ...result.phases },
	};
}

function deckReadBasics(context: BaseContext) {
	return Promise.all([
		call(userSettingsContractRouter.getPreferences, {}, { context }),
		getDecisionLearningAndSweep(context.db, requireOrgId(context)),
	]);
}

async function loadConfiguredDeckProjection(
	context: BaseContext,
	input: ViewInput,
	config: z.infer<typeof DecisionDeckConfigSchema>,
	spaces: Awaited<ReturnType<typeof workAppInventory>>["spaces"],
	destination: "deck" | "all" = "deck",
	onRoute?: (route: DeckRoutingReceipt) => void,
	basics: ReturnType<typeof deckReadBasics> = deckReadBasics(context),
) {
	const readsStarted = performance.now();
	const [preferences, { config: learningConfig, sweepReceipt }] = await basics;
	const orgId = requireOrgId(context);
	const timeZone = input.timeZone ?? preferences.preferences.timezone ?? "UTC";
	const projectId = input.projectId ?? config.projectId;
	const now = new Date();
	const qualification = learningConfig.deckPipeline.qualification;
	// Every open request is read; full pages keep the sequential page reads few.
	const inboxPage = 100;
	const [model, first, work, runtime, factories, autonomyHistory] =
		await Promise.all([
			withDecisionLearningConfig(context.db, orgId, learningConfig, () =>
				call(learningFeedbackContractRouter.model, {}, { context }),
			),
			call(
				workInteractionsContractRouter.listInbox,
				{ projectId, limit: inboxPage, states: ["open"] },
				{ context },
			),
			call(
				workApprovalsContractRouter.listInbox,
				{ projectId, limit: config.limit, statuses: ["pending"] },
				{ context },
			),
			projectId
				? Promise.resolve(null)
				: call(
						tediApprovalsContractRouter.list,
						{ status: "pending", decidableOnly: true },
						{ context },
					),
			factoryCards(context, config.factorySources, now, timeZone, spaces),
			factoryAutonomyHistory(context, config.factorySources),
		]);
	const requests = [...first.data];
	let cursor = first.nextCursor;
	// Read every bounded page; expose incompleteness if the safety ceiling is reached.
	for (let page = 1; cursor && page < 100; page++) {
		const next = await call(
			workInteractionsContractRouter.listInbox,
			{ projectId, limit: inboxPage, states: ["open"], cursor },
			{ context },
		);
		requests.push(...next.data);
		cursor = next.nextCursor;
	}
	const readsMs = performance.now() - readsStarted;
	const projectStarted = performance.now();
	const cards = projectDeckCards({
		requests,
		work: work.data,
		runtime: runtime?.data ?? [],
		model,
		now,
		timeZone,
		routing: config.routing,
		destination,
		staleDraftHours: config.staleDraftHours,
		onRoute,
		deferRanking: true,
	});
	const factoryStartIndex = cards.length;
	for (const { card, revision } of factories.cards) {
		if (!isOpen(card)) continue;
		const source = config.factorySources[card.sourceIndex]!;
		const viewer = resolveLearningActor(context);
		if (
			viewer.actorType === "user" &&
			viewer.actorId &&
			factoryCardDelivery({
				source,
				card,
				events: autonomyHistory.events,
				userId: viewer.actorId,
				sample: stableAuditSample(`${viewer.actorId}:${card.key}`),
				policies: config.classPolicies,
				routing: config.routing,
			}) === "auto"
		)
			continue;
		const route = routeFactoryCard(card, config.routing, now, model);
		if (route.destination !== "deck") continue;
		const project =
			config.factorySources[card.sourceIndex]?.run?.workProjectId ?? "Unfiled";
		cards.push({
			id: `factory:${card.key}`,
			kind: "decision",
			label: card.action || card.why || card.sourceText,
			project,
			urgency: "later",
			decision: null,
			source: `/work?tab=needs-you&type=decisions#card=factory:${card.key}`,
			requestedAt: card.runCreatedAt,
			dueAt: factoryCardDeadline(card),
			score: 0,
			factory: {
				outputId: card.outputId,
				sourceIndex: card.sourceIndex,
				rowIndex: card.rowIndex,
				revision,
				policyCritical: route.reason === "critical",
				score: route.score ?? undefined,
				draft: card.draft,
				why: card.why,
				sourceText: card.sourceText,
			},
		});
	}
	for (const card of cards)
		card.score = rankDeckCard(
			card,
			model,
			now,
			card.interaction?.request,
		).score;
	if (qualification.enabled) {
		annotateDeckAsk(cards, now, {
			timeZone,
			staleDraftHours: config.staleDraftHours,
			qualification,
		});
	} else if (factoryStartIndex < cards.length) {
		annotateDeckAsk(cards.slice(factoryStartIndex), now, {
			timeZone,
			staleDraftHours: config.staleDraftHours,
			qualification,
		});
	}
	const projectMs = performance.now() - projectStarted;
	let qualificationMs = 0;
	if (qualification.enabled) {
		const qualificationStarted = performance.now();
		const {
			applyDecisionGraphEnrichment,
			createDecisionGraphReader,
			fetchDecisionGraphEnrichment,
		} = await import("./decision-graph-reads");
		const subjects = cards.map((card) => ({
			id: card.id,
			workItemId: card.interaction?.request.workItemId,
		}));
		// Start external graph reads immediately so they overlap both the
		// canonical context CTE and source Work state lookup.
		const enrichmentPromise = fetchDecisionGraphEnrichment(
			createDecisionGraphReader(context.env, context.db),
			orgId,
			subjects,
		);
		const graph = await getDeckDecisionContexts(context.db, orgId, subjects);
		const sourceWork = new Map(
			cards.map((card) => [
				card.id,
				card.interaction?.request.workItemId ??
					graph
						.get(card.id)
						?.chain.find((step) => step.edge.kind === "card_from_work")?.node
						.id,
			]),
		);
		const [enrichment, states] = await Promise.all([
			enrichmentPromise,
			listDeckSourceStates(
				context.db,
				orgId,
				[...sourceWork.values()].filter((id): id is string => Boolean(id)),
				now,
			),
		]);
		applyDecisionGraphEnrichment(subjects, graph, enrichment);
		qualificationMs = performance.now() - qualificationStarted;
		console.info("deck_read_phase", {
			event: "deck_read_qualification_graph",
			durationMs: qualificationMs,
			count: cards.length,
		});
		for (const card of cards) {
			const facts = graph.get(card.id);
			const workId = sourceWork.get(card.id);
			const review = agentDecisionReviewIds(
				card.interaction?.request.metadata,
				card.interaction?.request.creatorType,
			);
			const stale = deckCardStale(
				{
					...card,
					request: card.interaction?.request,
					workItem: { disposition: workId ? states.get(workId) : undefined },
				},
				now,
				qualification,
				timeZone,
			);
			if (
				stale ||
				(!review &&
					qualification.alreadyDecided &&
					facts?.priorDecision &&
					card.responseKind !== "task") ||
				(qualification.graphDuplicates && facts?.supersededBy)
			) {
				card.actionable = false;
				card.overdue = false;
			}
			if (qualification.rankBlocked) {
				card.blocksCount = facts?.blocksCount ?? 0;
				if (facts?.blocksReach !== undefined)
					card.blocksScore = facts.blocksReach;
			}
		}
	}
	const rankStarted = performance.now();
	// Blocked counts and factory rows arrived after the first pass.
	applyDeckPriority(cards, now, timeZone);
	sortByDecisionFreshness(cards, now, timeZone);
	const rankMs = performance.now() - rankStarted;
	return {
		cards,
		count: cards.length,
		complete:
			!cursor &&
			!work.hasMore &&
			!runtime?.pagination.hasMore &&
			factories.complete,
		observedAt: now.toISOString(),
		model,
		config,
		sweepReceipt,
		phases: {
			readsMs,
			projectMs,
			qualificationMs,
			rankMs,
		},
	};
}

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
			import("@tedix/db/queries/decision-learning")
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
		import("./agent-decision-journal")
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
	const { prepareDeckCardFaces } = await import("./deck-card-face");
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
