import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import {
	cardSheetsForSource,
	cardsFromSheet,
	type MissingColumns,
	pendingRules,
	type PendingRule,
	type ReviewCard,
	ruleTextById,
} from "@tedix/api-contract/utils/card-review-sheet";
import { scoredCards } from "@tedix/api-contract/utils/card-review";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	type SheetState,
	cardReadFailures,
	sheetState,
} from "./card-review-state";

/**
 * Reads the card, rules and feedback sheets of every source and turns them
 * into scored review cards and pending rule suggestions.
 */
export function useCardReviewSheets(sources: CardReviewSource[]) {
	const outputLists = useQueries({
		queries: sources.map((source) => ({
			...canvasOutputsQueryOptions(source.workspaceId),
			...workRefreshOptions,
		})),
	});

	const sheetRefs = useMemo(() => {
		const cards: {
			sourceIndex: number;
			id: string;
			title: string;
			createdAt: string;
		}[] = [];
		const rules: { sourceIndex: number; id: string }[] = [];
		const feedback: { sourceIndex: number; id: string }[] = [];
		sources.forEach((source, sourceIndex) => {
			const items = outputLists[sourceIndex]?.data?.items ?? [];
			for (const output of cardSheetsForSource(source, items))
				cards.push({
					sourceIndex,
					id: output.id,
					title: output.title,
					createdAt: output.createdAt,
				});
			const titled = (title: string | undefined) =>
				title === undefined
					? undefined
					: items.find(
							(o) =>
								o.kind === "sheet" &&
								o.status === "active" &&
								o.title.trim() === title,
						);
			const rulesSheet = titled(source.rules?.sheetTitle);
			if (rulesSheet) rules.push({ sourceIndex, id: rulesSheet.id });
			const feedbackSheet = titled(source.feedbackSheetTitle);
			if (feedbackSheet) feedback.push({ sourceIndex, id: feedbackSheet.id });
		});
		return { cards, rules, feedback };
	}, [sources, outputLists]);

	const detailIds = useMemo(
		() => [
			...new Set([
				...sheetRefs.cards.map((s) => s.id),
				...sheetRefs.rules.map((s) => s.id),
			]),
		],
		[sheetRefs],
	);
	const details = useQueries({
		queries: detailIds.map((id) => ({
			...outputDetailQueryOptions(id),
			...workRefreshOptions,
		})),
	});
	const sheets = useMemo(() => {
		const map = new Map<string, SheetState>();
		detailIds.forEach((id, index) => {
			const data = details[index]?.data;
			const state = sheetState(
				data?.currentRevision.content,
				data?.currentRevision.revision,
			);
			if (state) map.set(id, state);
		});
		return map;
	}, [detailIds, details]);

	const { cards, allCards, missing } = useMemo(() => {
		const all: ReviewCard[] = [];
		const gaps: MissingColumns[] = [];
		for (const ref of sheetRefs.cards) {
			const state = sheets.get(ref.id);
			const source = sources[ref.sourceIndex];
			if (!state || !source) continue;
			const result = cardsFromSheet({
				source,
				sourceIndex: ref.sourceIndex,
				outputId: ref.id,
				sheetTitle: ref.title,
				runCreatedAt: ref.createdAt,
				body: state.body,
			});
			if ("missing" in result) gaps.push(result.missing);
			else all.push(...result.cards);
		}
		return { cards: scoredCards(all, sources), allCards: all, missing: gaps };
	}, [sheetRefs, sheets, sources]);

	const rules = useMemo(() => {
		const pending: PendingRule[] = [];
		const text = new Map<number, Map<string, string>>();
		for (const ref of sheetRefs.rules) {
			const source = sources[ref.sourceIndex];
			const state = sheets.get(ref.id);
			if (!source || !state) continue;
			pending.push(
				...pendingRules({
					source,
					sourceIndex: ref.sourceIndex,
					outputId: ref.id,
					body: state.body,
				}),
			);
			text.set(ref.sourceIndex, ruleTextById(source, state.body));
		}
		return { pending, text };
	}, [sheetRefs, sheets, sources]);

	const loading =
		outputLists.some((q) => q.isPending) ||
		details.some((q) => q.isPending && q.fetchStatus !== "idle");

	// Only reads that carry cards block the view, and only once their quiet
	// retries are spent. A rules sheet adds suggestions; its failure hides them.
	const unreadable = cardReadFailures(
		sources,
		outputLists,
		sheetRefs.cards.map((ref) => ({
			...ref,
			query: details[detailIds.indexOf(ref.id)],
		})),
	);
	const reads = [...outputLists, ...details];
	const retrying = reads.some((q) => q.isFetching);
	const retryFailed = () => {
		for (const query of reads) if (query.isError) void query.refetch();
	};

	return {
		sheets,
		cards,
		allCards,
		missing,
		rules,
		loading,
		unreadable,
		retrying,
		retryFailed,
	};
}
