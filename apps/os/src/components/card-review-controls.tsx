import {
	CaretLeft,
	CaretRight,
	ClockCountdown,
	Lightning,
	SkipForward,
	ThumbsDown,
	ThumbsUp,
} from "@phosphor-icons/react";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import { Button } from "@/components/kumo/button";
import { Kbd } from "@/components/kumo/kbd";
import { Text } from "@/components/kumo/text";
import { decisionText } from "@/shared/os-copy-decisions";
import { OS_COPY } from "@/shared/os-copy";
import { UndoButton } from "./card-review-panels";
import type { UndoEntry } from "./card-review-state";

/** Previous and next buttons with the open card's place in the queue. */
export function CardReviewPaging({
	position,
	total,
	canPage,
	onPage,
}: {
	position: number;
	total: number;
	canPage: boolean;
	onPage: (step: 1 | -1) => void;
}) {
	return (
		<nav
			aria-label={decisionText("Move between cards")}
			data-card-review-paging
			className="flex items-center justify-between gap-2"
		>
			<Button
				size="sm"
				variant="ghost"
				icon={<CaretLeft aria-hidden />}
				disabled={!canPage}
				onClick={() => onPage(-1)}
				aria-keyshortcuts="ArrowLeft"
			>
				{decisionText("Previous")}
			</Button>
			<Text
				as="span"
				role="caption"
				tone="secondary"
				aria-live="polite"
				data-card-review-position
			>
				{OS_COPY.decisionDeck.position(position + 1, total)}
			</Text>
			<Button
				size="sm"
				variant="ghost"
				icon={<CaretRight aria-hidden />}
				disabled={!canPage}
				onClick={() => onPage(1)}
				aria-keyshortcuts="ArrowRight"
			>
				{decisionText("Next")}
			</Button>
		</nav>
	);
}

/**
 * The verdict buttons under the open card, with snooze, skip, undo, the
 * keyboard hints and what the source's Do it actually does.
 */
export function CardReviewDecisionBar({
	doIt,
	actionLabel,
	disabled,
	running,
	canSkip,
	reasonCount,
	undo,
	busy,
	onDecide,
	onSnooze,
	onSkip,
	onUndo,
}: {
	doIt: CardReviewSource["doIt"];
	actionLabel: string | null;
	disabled: boolean;
	/** The open card's Do it run is in progress. */
	running: boolean;
	canSkip: boolean;
	reasonCount: number;
	undo: UndoEntry | null;
	busy: boolean;
	onDecide: (verdict: "useful" | "not_useful" | "do_it") => void;
	onSnooze: () => void;
	onSkip: () => void;
	onUndo: () => void;
}) {
	return (
		<>
			{/* On a phone the decision bar stays under the thumb while the card scrolls. */}
			<div className="flex flex-col gap-2 max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:border-t max-sm:border-kumo-line max-sm:bg-kumo-base max-sm:py-2">
				<div className="grid grid-cols-2 gap-2">
					<Button
						size="lg"
						variant="outline"
						className="h-14! w-full justify-center"
						icon={<ThumbsDown aria-hidden />}
						disabled={disabled}
						onClick={() => onDecide("not_useful")}
						aria-keyshortcuts="N"
					>
						{decisionText("Not useful")}
					</Button>
					<Button
						size="lg"
						variant="outline"
						className="h-14! w-full justify-center"
						icon={<ThumbsUp aria-hidden />}
						disabled={disabled}
						onClick={() => onDecide("useful")}
						aria-keyshortcuts="U"
					>
						{decisionText("Useful")}
					</Button>
					{actionLabel !== null && (
						<Button
							size="lg"
							className="col-span-2 h-14! w-full justify-center"
							icon={<Lightning aria-hidden />}
							disabled={disabled}
							loading={running}
							onClick={() => onDecide("do_it")}
							aria-keyshortcuts="D"
						>
							{running ? `Doing it: ${actionLabel}…` : actionLabel}
						</Button>
					)}
				</div>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex gap-1">
						<Button
							size="sm"
							variant="ghost"
							icon={<ClockCountdown aria-hidden />}
							onClick={onSnooze}
							aria-keyshortcuts="S"
						>
							{decisionText("Snooze")}
						</Button>
						<Button
							size="sm"
							variant="ghost"
							icon={<SkipForward aria-hidden />}
							onClick={onSkip}
							disabled={!canSkip}
							aria-keyshortcuts="K"
						>
							{decisionText("Skip")}
						</Button>
					</div>
					<UndoButton undo={undo} busy={busy} onUndo={onUndo} />
				</div>
			</div>
			<Text
				as="p"
				role="caption"
				tone="secondary"
				className="hidden text-center sm:block"
			>
				<Kbd>←</Kbd> <Kbd>→</Kbd> previous or next · <Kbd>N</Kbd> not useful ·{" "}
				<Kbd>U</Kbd> useful ·{" "}
				{actionLabel !== null && (
					<>
						<Kbd>D</Kbd> do it ·{" "}
					</>
				)}
				<Kbd>S</Kbd> snooze · <Kbd>K</Kbd> skip · <Kbd>W</Kbd> waiting ·{" "}
				<Kbd>1</Kbd>–<Kbd>{reasonCount}</Kbd> reasons · <Kbd>Z</Kbd> undo
			</Text>
			{doIt === "approve" && actionLabel !== null && (
				<Text as="p" role="caption" tone="secondary" className="text-center">
					{actionLabel} only saves your choice. Nothing is sent or changed yet.
				</Text>
			)}
			{doIt === "run_skill" && actionLabel !== null && (
				<Text as="p" role="caption" tone="secondary" className="text-center">
					Tedix does this now. It never sends mail or deletes anything; bigger
					jobs become a Work Item.
				</Text>
			)}
		</>
	);
}
