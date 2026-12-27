import { useFactoryDelivery } from "./use-factory-delivery";
import { useOmitRefused } from "./use-omit-refused";
import type { DecisionLearningModel } from "@tedix/api-contract/schemas/decision-learning";
import { workRefreshOptions } from "@/lib/work-refresh";
import type {
	DecisionDeckConfig,
	DeckRoutingPolicy,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { useDeckRoutingAudit } from "@/lib/use-deck-routing-audit";
import { cardIsDue } from "@tedix/api-contract/utils/card-schedule";
import { useCardSchedule } from "@/lib/use-card-schedule";
import { useQueries } from "@tanstack/react-query";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import {
	cardSheetsForSource,
	cardsFromSheet,
	type ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import {
	isOpen,
	routeFactoryCard,
	scoredCards,
} from "@tedix/api-contract/utils/card-review";
import {
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import { useVisibleCardSources } from "@/lib/use-visible-card-sources";

export function useFactoryCardCount(
	sources: readonly CardReviewSource[],
	routing?: DeckRoutingPolicy,
	model?: DecisionLearningModel,
	policies?: DecisionDeckConfig["classPolicies"],
) {
	const { now, timeZone } = useCardSchedule();
	const delivery = useFactoryDelivery(sources, policies, routing);
	const visible = useVisibleCardSources(
		sources,
		(source) => source.workspaceId,
	);
	const omitRefused = useOmitRefused();
	const outputs = useQueries({
		queries: visible.sources.map((source) => ({
			...canvasOutputsQueryOptions(source.workspaceId),
			...workRefreshOptions,
		})),
	}).map(omitRefused);
	const sheets = visible.sources.flatMap((source, index) =>
		cardSheetsForSource(source, outputs[index]?.data?.items ?? []).map(
			(sheet) => ({ source, sheet }),
		),
	);
	const details = useQueries({
		queries: sheets.map(({ sheet }) => ({
			...outputDetailQueryOptions(sheet.id),
			...workRefreshOptions,
		})),
	}).map(omitRefused);
	const loaded: ReviewCard[] = [];
	let invalid = false;
	for (const [index, { source, sheet }] of sheets.entries()) {
		const body = details[index]?.data?.currentRevision.content;
		if (!body) continue;
		if (body.kind !== "sheet") {
			invalid = true;
			continue;
		}
		const parsed = cardsFromSheet({
			source,
			sourceIndex: sources.indexOf(source),
			outputId: sheet.id,
			sheetTitle: sheet.title,
			runCreatedAt: sheet.createdAt,
			body,
		});
		if ("missing" in parsed) invalid = true;
		else loaded.push(...parsed.cards);
	}
	const cards: ReviewCard[] = [];
	const waiting: ReviewCard[] = [];
	const routes: ReturnType<typeof routeFactoryCard>[] = [];
	for (const card of scoredCards(loaded, sources, now)) {
		if (!isOpen(card) || !cardIsDue(card, now, timeZone)) continue;
		const route = routeFactoryCard(card, routing, now, model);
		routes.push(route);
		if (delivery.quiet(card)) continue;
		waiting.push(card);
		if (route.destination === "deck") cards.push(card);
	}
	useDeckRoutingAudit(routes);
	return {
		cards,
		/** Every open card that still waits on a person, deck- and feed-routed. */
		waiting,
		refetch: async () => {
			await Promise.all([visible.refetch(), delivery.refetch()]);
			await Promise.all(
				[...outputs, ...details].map((query) => query.refetch()),
			);
		},
		count: cards.length,
		pending:
			visible.pending ||
			[...outputs, ...details].some((query) => query.isPending),
		failed:
			invalid ||
			visible.failed ||
			[...outputs, ...details].some((query) => query.isError),
		more: outputs.some((query) => query.data?.truncated),
	};
}
