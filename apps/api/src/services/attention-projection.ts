import { call } from "@orpc/server";
import type { AttentionViewInputSchema } from "@tedix/api-contract/schemas/attention";
import { DecisionDeckConfigSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { agentDecisionReviewIds } from "@tedix/api-contract/utils/agent-decision-journal";
import {
	isOpen,
	routeFactoryCard,
} from "@tedix/api-contract/utils/card-review";
import { factoryCardDeadline } from "@tedix/api-contract/utils/card-schedule";
import { factoryCardDelivery } from "@tedix/api-contract/utils/decision-class-policy";
import { deckCardStale } from "@tedix/api-contract/utils/deck-ask";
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
import { stableAuditSample } from "@tedix/api-contract/utils/factory-class-autonomy";
import { getDecisionLearningAndSweep } from "@tedix/db/queries/decision-learning-config";
import { getDeckDecisionContexts } from "@tedix/db/queries/deck-decision-contexts";
import { listDeckSourceStates } from "@tedix/db/queries/work-items/deck-sweep";
import type * as z from "zod";
import { requireOrgId } from "../rpc/org-scope";
import type { BaseContext } from "../rpc/orpc";
import { learningFeedbackContractRouter } from "../rpc/routers/learning-feedback";
import { resolveLearningActor } from "../rpc/routers/learning-feedback-scope";
import { tediApprovalsContractRouter } from "../rpc/routers/tedi-approvals";
import { userSettingsContractRouter } from "../rpc/routers/user-settings";
import { workApprovalsContractRouter } from "../rpc/routers/work-approvals";
import { workInteractionsContractRouter } from "../rpc/routers/work-interactions";
import {
	appManifest,
	deckConfigWithReviewSources,
	workAppInventory,
} from "./attention-deck-config";
import {
	factoryAutonomyHistory,
	factoryCards,
} from "./attention-factory-cards";
import { withDecisionLearningConfig } from "./decision-learning";

export type ViewInput = z.infer<typeof AttentionViewInputSchema>;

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
	const [
		preferences,
		{ config: learningConfig, sweepReceipt, delegatedApprovals },
	] = await basics;
	const orgId = requireOrgId(context);
	// Every inbox page needs the lead agent; do not read the organization again.
	const inboxContext: BaseContext = {
		...context,
		delegatedApprovals: { organizationId: orgId, policy: delegatedApprovals },
	};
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
				{ context: inboxContext },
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
			{ context: inboxContext },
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
