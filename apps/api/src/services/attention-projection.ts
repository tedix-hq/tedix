import {
	workSourceManifest,
	workViewRole,
} from "@tedix/api-contract/assets/work-view-blueprint";
import { call } from "@orpc/server";
import type * as z from "zod";
import { AttentionViewInputSchema } from "@tedix/api-contract/schemas/attention";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import {
	applyDeckPriority,
	rankDeckCard,
	sortByDecisionFreshness,
} from "@tedix/api-contract/utils/deck-card-ranking";
import {
	annotateDeckAsk,
	projectDeckCards,
} from "@tedix/api-contract/utils/deck-projection";
import type { DeckRoutingReceipt } from "@tedix/api-contract/utils/deck-routing";
import {
	cardIsDue,
	factoryCardDeadline,
} from "@tedix/api-contract/utils/card-schedule";
import {
	cardSheetsForSource,
	cardsFromSheet,
	type ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import { factorySourcesFromManifest } from "@tedix/api-contract/utils/card-review-manifest";
import {
	isOpen,
	routeFactoryCard,
	scoredCards,
} from "@tedix/api-contract/utils/card-review";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import { workApprovalsContractRouter } from "../rpc/routers/work-approvals";
import { tediApprovalsContractRouter } from "../rpc/routers/tedi-approvals";
import { learningFeedbackContractRouter } from "../rpc/routers/learning-feedback";
import { resolveLearningActor } from "../rpc/routers/learning-feedback-scope";
import { stableAuditSample } from "@tedix/api-contract/utils/factory-class-autonomy";
import { factoryCardDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { readVisibleOutputRevision } from "../rpc/routers/os-output-access";
import { listVisibleWorkspaceSheets } from "../rpc/routers/os-output-sheet-visibility";
import { userSettingsContractRouter } from "../rpc/routers/user-settings";
import { requireOrgId } from "../rpc/org-scope";
import { getDecisionLearningAndSweep } from "@tedix/db/queries/decision-learning-config";
import { getDeckDecisionContexts } from "@tedix/db/queries/deck-decision-contexts";
import { listDeckSourceStates } from "@tedix/db/queries/work-items/deck-sweep";
import { withDecisionLearningConfig } from "./decision-learning";
import { agentDecisionReviewIds } from "@tedix/api-contract/utils/agent-decision-journal";
import { deckCardStale } from "@tedix/api-contract/utils/deck-ask";
import {
	listCardSourceApps,
	listOsWorkApps,
} from "@tedix/db/queries/os-workspaces/work-apps";
import { mapGadgetRevision } from "../rpc/routers/workspace-mappers";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

export type ViewInput = z.infer<typeof AttentionViewInputSchema>;

export async function workAppInventory(context: BaseContext) {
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
		// Card review apps need no Work navigation to contribute their sources.
		reviewSources: sourceApps.flatMap(({ gadget, revision }) => {
			if (!visible.has(gadget.workspaceId)) return [];
			let manifest: unknown;
			try {
				manifest = JSON.parse(revision.manifest);
			} catch (error) {
				console.warn({
					event: "card_source_manifest_invalid_json",
					gadgetId: gadget.id,
					revisionId: revision.id,
					exception: safeExceptionTopology(error),
				});
				return [];
			}
			const binding = factorySourcesFromManifest(manifest);
			return binding?.path === "sources" ? binding.sources : [];
		}),
	};
}

export function deckConfigWithReviewSources(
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

export function appManifest(
	apps: Pick<Awaited<ReturnType<typeof workAppInventory>>, "items">,
	role: "deck" | "feed",
	gadgetId?: string,
	optional = false,
) {
	const candidates = apps.items.filter(
		({ gadget, currentRevision: { manifest } }) =>
			(!gadgetId || gadget.id === gadgetId) &&
			manifest.navigation?.work === role,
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

export async function factoryAutonomyHistory(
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

export async function factoryCards(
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

export async function loadConfiguredDeckProjection(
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
