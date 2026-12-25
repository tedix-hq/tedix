import type { ReactNode } from "react";
import { CardSnooze } from "@/components/card-snooze";
import { DeckStewardHandoff } from "@/components/deck-steward-handoff";
import { DeckNotUseful } from "@/components/deck-not-useful";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import {
	DeckCurationContext,
	DeckDraftContext,
	DeckFooterContext,
	DeckNoticeContext,
	type DeckCardDraft,
} from "@/components/deck-presentation-context";
import {
	ProposerContext,
	ShortcutTooltip,
} from "@/components/feed-deck-primitives";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { Button } from "@/components/kumo/button";
import { osQuery } from "@/lib/os-query-options";
import { decisionText } from "@/shared/os-copy-decisions";
import {
	DecisionDeckNotices,
	DecisionDeckSelectedCard,
	decisionDeckProposer,
} from "./decision-deck-detail-views";
import type { DecisionDeck } from "./use-decision-deck";

export function DecisionDeckDetail({
	deck,
	config,
	drafts,
	selectedCardKey,
	pageButton,
	phonePaging,
}: {
	deck: DecisionDeck;
	config: DecisionDeckConfig;
	drafts: { current: Map<string, DeckCardDraft> };
	selectedCardKey: string | null;
	pageButton: (direction: "previous" | "next") => ReactNode;
	phonePaging: ReactNode;
}) {
	const {
		mode,
		selected,
		practiceMode,
		saving,
		clearFocusCard,
		setIndex,
		client,
		current,
		later,
		optimisticDecision,
		filtered,
	} = deck;
	if (!selected) return null;
	const laneFailureDecision =
		selected.row?.request.creatorType === "system" &&
		selected.row.request.metadata.source === "lane-failure-limit";
	return (
		<div className="fd-deck-current">
			<DeckNoticeContext.Provider
				value={<DecisionDeckNotices deck={deck} deadline={selected.deadline} />}
			>
				<DeckCurationContext.Provider
					value={
						<>
							{mode === "decide" &&
							!practiceMode &&
							!laneFailureDecision &&
							selected.row?.request ? (
								<DeckNotUseful
									key={`${selected.row.request.id}:${selected.row.request.version}`}
									request={selected.row.request}
									disabled={saving}
								/>
							) : null}
							{mode === "decide" &&
								!laneFailureDecision &&
								selected?.row?.request.kind === "question" &&
								selected.row.request.metadata.approvalOperation ===
									undefined && (
									<DeckStewardHandoff
										key={`steward:${selected.row.request.id}:${selected.row.request.version}`}
										request={selected.row.request}
										reason={selected.priority.reason}
										onRouted={async () => {
											clearFocusCard();
											setIndex(0);
											await client.invalidateQueries({
												queryKey: osQuery.workInteractions.key(),
											});
										}}
									/>
								)}
						</>
					}
				>
					<DeckFooterContext.Provider
						value={
							mode !== "history" && (
								<>
									{mode === "decide" &&
										!laneFailureDecision &&
										selected?.row && (
											<CardSnooze
												key={`snooze:${selected.row.request.id}:${selected.row.request.version}`}
												request={selected.row.request}
												onSnoozed={async () => {
													clearFocusCard();
													setIndex(0);
													await client.invalidateQueries({
														queryKey: osQuery.workInteractions.key(),
													});
												}}
											/>
										)}
									{!current?.options.some(
										(option) => option.intent === "later",
									) && (
										<ShortcutTooltip
											label={decisionText(
												"Not now · back next time you open Decisions",
											)}
											shortcut="L"
										>
											<Button
												variant="outline"
												data-deck-later
												onClick={() => later?.()}
											>
												{decisionText("Not now")}
											</Button>
										</ShortcutTooltip>
									)}
								</>
							)
						}
					>
						{" "}
						<ProposerContext.Provider
							value={decisionDeckProposer(deck, selected)}
						>
							<OptimisticDeckDecisionContext.Provider
								value={optimisticDecision}
							>
								<DeckDraftContext.Provider
									value={
										mode !== "history" && selectedCardKey
											? {
													key: selectedCardKey,
													read: (key) => drafts.current.get(key),
													write: (key, value) => {
														if (value) drafts.current.set(key, value);
														else drafts.current.delete(key);
													},
													clear: (key) => {
														drafts.current.delete(key);
													},
												}
											: null
									}
								>
									<div
										key={selectedCardKey ?? selected.id}
										className="fd-decision-stack"
										data-has-next={filtered.length > 1}
										data-instant={mode === "decide"}
									>
										<DecisionDeckSelectedCard
											deck={deck}
											selected={selected}
											config={config}
										/>
									</div>
								</DeckDraftContext.Provider>
							</OptimisticDeckDecisionContext.Provider>
						</ProposerContext.Provider>
					</DeckFooterContext.Provider>
				</DeckCurationContext.Provider>
			</DeckNoticeContext.Provider>
			{phonePaging}
			{mode === "history" ? (
				<div className="fd-deck-navigation">
					{pageButton("previous")}
					{pageButton("next")}
				</div>
			) : null}
		</div>
	);
}
