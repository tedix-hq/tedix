import { lazy, Suspense, type ComponentProps, type ReactNode } from "react";
import { ALL_CARD_SOURCES } from "@/lib/card-source-filter";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import {
	DeckProgress,
	DeckCompletion,
	DeckCardSkeleton,
} from "@/components/deck-progress";
import { DeckAskStrip } from "@/components/deck-ask-strip";
import { DeckClosure } from "@/components/feed-deck-primitives";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { Button } from "@/components/kumo/button";
import { WorkReadNotice } from "@/components/work-read-region";
import { Text } from "@/components/kumo/text";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import { UnsavedAnswerList } from "@/components/unsaved-answer-list";
import { DeckWaitingList } from "./decision-deck-waiting";
import type { DecisionDeck } from "./use-decision-deck";

const FactoryCards = lazy(() =>
	import("@/components/card-review-app").then((module) => ({
		default: module.CardReviewApp,
	})),
);

/** The progress line, read notices and whichever card or empty state the queue shows. */
export function DecisionDeckList({
	deck,
	config,
	paging,
	phonePaging,
	children,
}: {
	deck: DecisionDeck;
	config: DecisionDeckConfig;
	paging: ComponentProps<typeof DeckProgress>["paging"];
	phonePaging: ReactNode;
	/** The selected card, shown when the queue has one. */
	children: ReactNode;
}) {
	const {
		mode,
		selected,
		counting,
		countPartial,
		progress,
		waitingMode,
		decisions,
		learningQuery,
		filtered,
		search,
		detailsOnly,
		filtersActive,
		saving,
		expiresAt,
		practiceMode,
		rows,
		inbox,
		approvals,
		history,
		setMode,
		setIndex,
		setFocusCard,
		setBand,
		setKind,
		setSource,
		setProject,
		setUrgency,
		setSearch,
		clearFocusCard,
		projectLabel,
		now,
		factories,
		optimisticDecision,
		focusCard,
		show,
		focusedFactoryCard,
		available,
		practice,
		metrics,
	} = deck;
	const historyRead = mode === "history" ? history : undefined;
	const canShowEmptyState =
		practiceMode ||
		(!(decisions.failed || learningQuery.isError) &&
			(historyRead
				? !historyRead.isPending && !historyRead.isError
				: !decisions.pending && !learningQuery.isPending));
	const noSearchMatches =
		canShowEmptyState &&
		Boolean(search.trim()) &&
		filtered.length === 0 &&
		!(mode === "decide" && focusCard);
	const openHistory = () => {
		clearFocusCard();
		setMode("history");
		setIndex(0);
	};
	return (
		<>
			{mode === "decide" && (
				<UnsavedAnswerList
					shownId={selected?.id}
					isOpen={(id) =>
						[...rows, ...detailsOnly].some((row) => row.id === id)
					}
					onOpen={show}
				/>
			)}
			{(counting ||
				(!waitingMode && filtered.some((row) => row.id === selected?.id))) && (
				<DeckProgress
					counting={counting}
					partial={countPartial}
					total={filtered.length}
					position={filtered.findIndex((row) => row.id === selected?.id) + 1}
					filtered={filtersActive}
					paging={paging}
					leading={
						mode === "decide" ? (
							<DeckAskStrip card={selected} expiresAt={expiresAt} />
						) : undefined
					}
				/>
			)}
			{practiceMode && (
				<Text role="label" tone="secondary" className="fd-practice-notice">
					Practice only. Choices below stay in this preview and never approve
					Work, send messages or teach your real profile.
				</Text>
			)}
			{!practiceMode && (
				<WorkReadNotice
					failed={
						decisions.failed || learningQuery.isError || historyRead?.isError
					}
					partial={rows.length > 0}
					errors={[
						inbox,
						decisions.approvalRequests,
						approvals,
						decisions.workApprovals,
						learningQuery,
						historyRead,
					].map((query) => query?.error ?? query?.failureReason)}
					retrying={
						inbox.isFetching ||
						decisions.approvalRequests?.isFetching ||
						approvals.isFetching ||
						decisions.workApprovals.isFetching ||
						learningQuery.isFetching ||
						historyRead?.isFetching
					}
					retry={() => {
						void decisions.refetch();
						void learningQuery.refetch();
						void historyRead?.refetch();
					}}
				/>
			)}
			{!selected &&
			!practiceMode &&
			(mode === "history"
				? history.isPending
				: decisions.pending || learningQuery.isPending) &&
			!(decisions.failed || learningQuery.isError) ? (
				<DeckCardSkeleton />
			) : noSearchMatches ? (
				<section className="fd-closure">
					<Text as="h2" role="section">
						{OS_COPY.decisionDeck.noMatches}
					</Text>
					{mode !== "history" && (
						<Button variant="ghost" onClick={openHistory}>
							{decisionText("Search decision history")}
						</Button>
					)}
				</section>
			) : waitingMode ? (
				<DeckWaitingList
					rows={filtered}
					groupApprovals={config.routineApprovalPresentation !== "individual"}
					onOpen={(cardId) => {
						setMode("decide");
						setIndex(0);
						setFocusCard(cardId);
					}}
					projectLabel={projectLabel}
					now={now}
				/>
			) : mode === "decide" &&
			  (selected?.id.startsWith("factory:") || focusedFactoryCard) ? (
				<div className="fd-deck-current">
					<Suspense fallback={<DeckCardSkeleton />}>
						{factories.pending ? (
							<DeckCardSkeleton />
						) : (
							<OptimisticDeckDecisionContext.Provider
								value={optimisticDecision}
							>
								<FactoryCards
									key={selected?.id ?? focusCard}
									inDeck
									routing={config.routing}
									classPolicies={config.classPolicies}
									config={{ version: 1, sources: factories.sources }}
									focusCardKey={(selected?.id ?? focusCard)!.slice(
										"factory:".length,
									)}
								/>
							</OptimisticDeckDecisionContext.Provider>
						)}
					</Suspense>
					{phonePaging}
				</div>
			) : mode === "decide" && focusCard && !selected ? (
				<div className="grid gap-3">
					<Text>
						{decisions.pending
							? "Opening that decision…"
							: "That decision is no longer available in this view."}
					</Text>
					{decisions.pending ? null : (
						<Button variant="outline" onClick={clearFocusCard}>
							{decisionText("Back to Decisions")}
						</Button>
					)}
				</div>
			) : selected ? (
				<>{children}</>
			) : (
				canShowEmptyState &&
				(mode === "decide" &&
				progress.total > 0 &&
				progress.completed === progress.total ? (
					<DeckCompletion
						total={progress.total}
						filtered={filtersActive}
						saving={saving}
						detailsOnly={detailsOnly.length > 0}
						onClearFilters={() => {
							setBand("all");
							setKind("all");
							setSource(ALL_CARD_SOURCES);
							setProject("all");
							setUrgency("all");
							setSearch("");
							setIndex(0);
						}}
					/>
				) : available.length > 0 ? (
					<Text>{OS_COPY.decisionDeck.noMatches}</Text>
				) : (
					<DeckClosure
						onHistory={openHistory}
						summary={
							practiceMode
								? practice.length > 0
									? `${practice.length} practice choices in this preview.`
									: undefined
								: detailsOnly.length > 0
									? decisionText("Only proposals that miss details are left.")
									: metrics.decisionsToday > 0
										? OS_COPY.feedDeckVisual.doneToday(metrics.decisionsToday)
										: undefined
						}
						streak={
							!practiceMode && config.gamification && metrics.streak > 0
								? OS_COPY.decisionDeck.streak(metrics.streak)
								: undefined
						}
					/>
				))
			)}
		</>
	);
}
