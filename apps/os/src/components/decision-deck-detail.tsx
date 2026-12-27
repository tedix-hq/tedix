import type { ReactNode } from "react";
import { DeckCardHelpers } from "@/components/deck-card-helpers";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import {
	DeckDraftContext,
	DeckNoticeContext,
	type DeckCardDraft,
} from "@/components/deck-presentation-context";
import { ProposerContext } from "@/components/feed-deck-primitives";
import type { DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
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
	const { mode, selected, optimisticDecision, filtered } = deck;
	if (!selected) return null;
	return (
		<div className="fd-deck-current">
			<DeckNoticeContext.Provider
				value={<DecisionDeckNotices deck={deck} deadline={selected.deadline} />}
			>
				<DeckCardHelpers
					key={selectedCardKey ?? selected.id}
					deck={deck}
					selected={selected}
				>
					<ProposerContext.Provider
						value={decisionDeckProposer(deck, selected)}
					>
						<OptimisticDeckDecisionContext.Provider value={optimisticDecision}>
							<DeckDraftContext.Provider
								value={
									mode !== "history" && selectedCardKey
										? {
												key: selectedCardKey,
												target:
													mode === "decide"
														? {
																id: selected.id,
																version: selected.row?.request.version ?? 0,
																title: selected.label,
															}
														: undefined,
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
				</DeckCardHelpers>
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
