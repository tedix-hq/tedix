import { DotsThree } from "@phosphor-icons/react";
import { createPortal } from "react-dom";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { DecisionContextSection } from "@/components/decision-context-section";
import {
	DecisionFooterActions,
	isAnswer,
} from "@/components/decision-footer-actions";
import { DecisionLearningWhy } from "@/components/decision-learning-context";
import { Button } from "@/components/kumo/button";
import { CardFooter } from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { decisionText } from "@/shared/os-copy-decisions";

export function DecisionFooter({ view }: { view: DecisionCardView }) {
	const { footer, saved, secureConnection, deckHelpers, disabled } = view;
	if (saved || secureConnection) return null;
	return (
		<CardFooter ref={footer} tabIndex={-1} className="grid gap-3">
			<DecisionWhy view={view} />
			{deckHelpers?.panel}
			<DecisionFooterActions view={view}>
				{(!disabled ||
					view.actions.some((action) => !isAnswer(action)) ||
					deckHelpers ||
					view.why ||
					view.learnedWhy ||
					view.faceState?.onOpenSettings) && <DecisionMenu view={view} />}
			</DecisionFooterActions>
		</CardFooter>
	);
}

/** Everything a person can do with the card that does not answer it. */
function DecisionMenu({ view }: { view: DecisionCardView }) {
	const {
		actions,
		busy,
		choose,
		buttonLabel,
		disabled,
		outcomeRow,
		delegateAction,
		recommended,
		revision,
		revisionsOpen,
		setRevisionsOpen,
		feedbackOpen,
		setFeedbackOpen,
		deckHelpers,
		rail,
		why,
		learnedWhy,
		faceState,
		painted,
	} = view;
	const trigger = {
		variant: "ghost",
		size: "icon",
		className: "fd-action-more !size-10 max-sm:!size-11 coarse:!size-11",
		"aria-label": decisionText("More actions"),
		disabled: busy && !disabled,
	} as const;
	// The menu attaches on the render after the card appears; until then the
	// same button shows in its place.
	if (!painted)
		return (
			<Button {...trigger}>
				<DotsThree aria-hidden weight="bold" size={20} />
			</Button>
		);
	const decideForMe =
		delegateAction ?? (outcomeRow && !disabled ? recommended : undefined);
	const change =
		!disabled &&
		view.allowEdits &&
		(view.kind === "outbound" || view.editAction)
			? () => view.setEditing(!view.editing)
			: !disabled && outcomeRow && (revision || view.feedbackAction)
				? () => {
						if (revision) {
							setRevisionsOpen(true);
							view.setChangeRequest((value) => value + 1);
						} else setFeedbackOpen(true);
					}
				: undefined;
	const later = actions.filter((action) => action.intent === "later");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger render={<Button {...trigger} />}>
				<DotsThree aria-hidden weight="bold" size={20} />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				{later.map((action) => (
					<DropdownMenuItem
						key={action.id}
						disabled={busy || action.disabled}
						onClick={() => choose(action)}
					>
						{buttonLabel(action)}
					</DropdownMenuItem>
				))}
				{deckHelpers?.menu}
				{decideForMe && (
					<DropdownMenuItem
						disabled={busy}
						data-decide-for-me
						onClick={() => choose(decideForMe)}
					>
						{delegateAction && !outcomeRow
							? buttonLabel(delegateAction)
							: decisionText("Decide for me")}
					</DropdownMenuItem>
				)}
				{(later.length > 0 || deckHelpers || decideForMe) && (
					<DropdownMenuSeparator />
				)}
				{change && (
					<DropdownMenuItem disabled={busy} onClick={change}>
						{decisionText(view.editing ? "Preview" : "Change…")}
					</DropdownMenuItem>
				)}
				{!disabled && !feedbackOpen && (
					<DropdownMenuItem onClick={() => setFeedbackOpen(true)}>
						{decisionText("Give feedback")}
					</DropdownMenuItem>
				)}
				{revision && (
					<DropdownMenuItem onClick={() => setRevisionsOpen((open) => !open)}>
						{decisionText(
							revisionsOpen ? "Hide versions" : "Versions and changes",
						)}
					</DropdownMenuItem>
				)}
				{(why || learnedWhy) && (
					<DropdownMenuItem
						onClick={() =>
							rail ? rail.openSection("why") : view.setWhyOpen((open) => !open)
						}
					>
						{decisionText("Why am I seeing this")}
					</DropdownMenuItem>
				)}
				{faceState?.onOpenSettings && (
					<DropdownMenuItem onClick={faceState.onOpenSettings}>
						{decisionText("Card settings")}
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** Why the card reached this person: in the context panel, or on the card without one. */
function DecisionWhy({ view }: { view: DecisionCardView }) {
	const { why, learnedWhy, rail, whyOpen, setWhyOpen, whyTarget } = view;
	if (!why && !learnedWhy) return null;
	const reasons = (
		<>
			{why}
			{learnedWhy && <DecisionLearningWhy explanation={learnedWhy} />}
		</>
	);
	if (rail)
		return (
			<DecisionContextSection
				sectionId="why"
				title={decisionText("Why am I seeing this")}
			>
				{reasons}
			</DecisionContextSection>
		);
	return (
		whyTarget &&
		createPortal(
			<Collapsible open={whyOpen} onOpenChange={setWhyOpen}>
				<CollapsibleDefaultContent className="text-kumo-subtle" keepMounted>
					{reasons}
				</CollapsibleDefaultContent>
			</Collapsible>,
			whyTarget,
		)
	);
}
