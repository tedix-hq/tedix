import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import {
	type Verdict,
	whyThisCard,
} from "@tedix/api-contract/utils/card-review";
import { FactoryCardRevisionPanel } from "@/components/factory-card-revision-panel";
import {
	CardReviewDecisionBar,
	CardReviewPaging,
} from "./card-review-controls";
import { AllowOrganising, type NeedsAccess } from "./card-review-panels";
import type { UndoEntry } from "./card-review-state";
import { ReasonPicker, SwipeCard } from "./card-review-swipe-card";

/**
 * The open card in the standalone view: its face, draft revision, reasons
 * and the controls that decide it or move to another card.
 */
export function CardReviewOpenCard({
	card,
	source,
	ruleText,
	sheetRevision,
	needsAccess,
	onAllowed,
	position,
	total,
	canPage,
	onPage,
	chips,
	allChips,
	selectedChips,
	onToggleChip,
	note,
	onNote,
	actionLabel,
	busy,
	revisionPending,
	onRevisionPending,
	running,
	undo,
	decide,
	onSnooze,
	onSkip,
	onUndo,
}: {
	card: ReviewCard;
	source: CardReviewSource;
	ruleText: Map<string, string> | undefined;
	/** The card sheet's current revision, when it has been read. */
	sheetRevision: number | undefined;
	needsAccess: NeedsAccess | null;
	onAllowed: () => void;
	/** The card's place in the waiting queue, or -1 when it is not in it. */
	position: number;
	total: number;
	canPage: boolean;
	onPage: (step: 1 | -1) => void;
	chips: { useful: readonly string[]; notUseful: readonly string[] };
	allChips: readonly string[];
	selectedChips: readonly string[];
	onToggleChip: (chip: string) => void;
	note: string;
	onNote: (note: string) => void;
	actionLabel: string | null;
	busy: boolean;
	revisionPending: boolean;
	onRevisionPending: (pending: boolean) => void;
	/** This card's Do it run is in progress. */
	running: boolean;
	undo: UndoEntry | null;
	decide: (verdict: Verdict["kind"]) => void;
	onSnooze: () => void;
	onSkip: () => void;
	onUndo: () => void;
}) {
	const disabled = busy || revisionPending;
	return (
		<>
			{needsAccess?.cardKey === card.key && (
				<AllowOrganising access={needsAccess} onAllowed={onAllowed} />
			)}
			{total > 1 && position >= 0 && (
				<CardReviewPaging
					position={position}
					total={total}
					canPage={canPage}
					onPage={onPage}
				/>
			)}
			<SwipeCard
				key={card.key}
				card={card}
				ruleText={ruleText}
				rankedFor={whyThisCard(source, card)}
				onSwipe={(direction) =>
					decide(direction === "right" ? "useful" : "not_useful")
				}
				disabled={disabled}
			/>
			{card.draft && sheetRevision !== undefined && (
				<FactoryCardRevisionPanel
					key={`revise:${card.key}`}
					card={card}
					source={source}
					revision={sheetRevision}
					onPending={onRevisionPending}
				/>
			)}
			<ReasonPicker
				chips={chips}
				allChips={allChips}
				selected={selectedChips}
				onToggle={onToggleChip}
				note={note}
				onNote={onNote}
			/>
			<CardReviewDecisionBar
				doIt={source.doIt}
				actionLabel={actionLabel}
				disabled={disabled}
				running={running}
				canSkip={total >= 2}
				reasonCount={allChips.length}
				undo={undo}
				busy={busy}
				onDecide={decide}
				onSnooze={onSnooze}
				onSkip={onSkip}
				onUndo={onUndo}
			/>
		</>
	);
}
