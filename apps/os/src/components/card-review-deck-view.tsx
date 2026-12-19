import type { ReactNode } from "react";
import type {
	DecisionDeckConfig,
	DeckRoutingPolicy,
} from "@tedix/api-contract/schemas/os-decision-deck";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import {
	formatReason,
	plainWhy,
	type Verdict,
	whyThisCard,
} from "@tedix/api-contract/utils/card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import type { CardReviewActionResult } from "@/components/card-review-webmcp-tools";
import { DecisionLearningFeedback } from "@/components/decision-learning-feedback";
import { FactoryAgentHandoff } from "@/components/factory-agent-handoff";
import { FactoryCardRevisionPanel } from "@/components/factory-card-revision-panel";
import { DeckClosure } from "@/components/feed-deck-primitives";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { decisionText } from "@/shared/os-copy-decisions";
import { OS_COPY } from "@/shared/os-copy";
import {
	AllowOrganising,
	AllowOrganisingStep,
	type NeedsAccess,
} from "./card-review-panels";
import { FaceChips, RankedFor, SourceLine } from "./card-review-swipe-card";

/** The card review app inside the Decision Deck: one card as a Work decision card. */
export function CardReviewDeckView({
	learningEventId,
	sources,
	routing,
	classPolicies,
	readFailure,
	card,
	source,
	actionLabel,
	sheetRevision,
	needsAccess,
	onAllowed,
	allowedRetries,
	pending,
	onRevisionPending,
	loading,
	focusCardKey,
	hasCards,
	hasNext,
	reviewed,
	onDeparting,
	onDecisionSettled,
	decide,
	snooze,
}: {
	learningEventId: string | null;
	sources: CardReviewSource[];
	routing?: DeckRoutingPolicy;
	classPolicies?: DecisionDeckConfig["classPolicies"];
	/** The read failure notice; replaces the card when set. */
	readFailure: ReactNode | false;
	card: ReviewCard | null;
	source: CardReviewSource | undefined;
	actionLabel: string | null;
	/** The card sheet's current revision, when it has been read. */
	sheetRevision: number | undefined;
	needsAccess: NeedsAccess | null;
	onAllowed: () => void;
	allowedRetries: number;
	pending: boolean;
	onRevisionPending: (pending: boolean) => void;
	loading: boolean;
	focusCardKey?: string;
	hasCards: boolean;
	hasNext: boolean;
	reviewed: number;
	onDeparting: (card: ReviewCard) => void;
	onDecisionSettled: () => void;
	decide: (
		verdict: Verdict["kind"],
		reasonOverride?: string,
	) => Promise<CardReviewActionResult>;
	snooze: () => CardReviewActionResult;
}) {
	return (
		<div
			data-card-review
			className="fd-decision-stack grid min-w-0 gap-4"
			data-has-next={hasNext}
		>
			<DecisionLearningFeedback eventId={learningEventId} />
			<FactoryAgentHandoff
				sources={sources}
				routing={routing}
				policies={classPolicies}
			/>
			{readFailure ? (
				readFailure
			) : card && source ? (
				<>
					{needsAccess?.cardKey === card.key && (
						<AllowOrganising access={needsAccess} onAllowed={onAllowed} />
					)}
					<WorkDecisionCard
						key={`${card.key}:${allowedRetries}`}
						autoFocus
						kind="decision"
						title={(card.action || plainWhy(card.why) || card.sourceText).slice(
							0,
							500,
						)}
						askedBy={source.label}
						body={card.draft}
						pending={pending}
						content={
							<div className="grid min-w-0 gap-3">
								<FaceChips card={card} />
								<RankedFor text={whyThisCard(source, card)} />
								<SourceLine text={card.sourceText} />
								{card.draft && <Text>{card.draft}</Text>}
								{card.draft && sheetRevision !== undefined && (
									<FactoryCardRevisionPanel
										key={card.key}
										card={card}
										source={source}
										revision={sheetRevision}
										onPending={onRevisionPending}
									/>
								)}
							</div>
						}
						why={<Text>{plainWhy(card.why)}</Text>}
						rejectReasons={source.scoring?.skipReasonChips.map(
							(chip) => chip.label,
						)}
						actions={[
							// A drafting action already records that the suggestion was useful.
							...(source.doIt === "run_skill" && card.action && actionLabel
								? []
								: [
										{
											id: "useful",
											label: decisionText("Useful"),
											intent: "approve" as const,
											description: decisionText(
												"Records that this suggestion is useful; does not carry it out.",
											),
										},
									]),
							{
								id: "not_useful",
								label: decisionText("Not useful"),
								intent: "reject",
								description: decisionText(
									"Records that this suggestion is not useful.",
								),
							},
							...(card.action && actionLabel
								? [
										{
											id: "do_it",
											label: actionLabel,
											intent: "approve" as const,
											description: decisionText(
												source.doIt === "approve"
													? "Marks this suggestion to do; it does not carry it out."
													: source.doIt === "copy_and_open"
														? "Copies the draft and opens the source for you to finish."
														: "Starts the configured action.",
											),
										},
									]
								: []),
							{ id: "later", label: decisionText("Later"), intent: "later" },
						]}
						onDecisionSettled={onDecisionSettled}
						onDecision={async (feedback) => {
							onDeparting(card);
							const result =
								feedback.action === "later"
									? snooze()
									: await decide(
											feedback.action as Verdict["kind"],
											formatReason(
												feedback.reason ? [feedback.reason] : [],
												feedback.feedback ?? "",
											),
										);
							if (!result.ok)
								throw "needsAccess" in result && result.needsAccess
									? new AllowOrganisingStep(result.error)
									: new Error(result.error);
						}}
					/>
				</>
			) : loading ? (
				<LoadingArea className="h-40" label={OS_COPY.feed.loading} />
			) : focusCardKey ? (
				<Text>That decision is no longer available in this view.</Text>
			) : (
				<DeckClosure
					title={
						hasCards
							? OS_COPY.feedDeckVisual.clear
							: decisionText("No cards yet")
					}
					summary={
						reviewed
							? OS_COPY.feedDeckVisual.doneToday(reviewed)
							: decisionText(
									"New cards appear here after the next factory run.",
								)
					}
				/>
			)}
		</div>
	);
}
