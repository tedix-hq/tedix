import { Fragment, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { DecisionContextSection } from "@/components/decision-context-section";
import { DecisionLearningWhy } from "@/components/decision-learning-context";
import { ShortcutTooltip } from "@/components/feed-deck-primitives";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { decisionText } from "@/shared/os-copy-decisions";

/** The card's keydown handler owns these keys; the tooltips only show them. */
const ACTION_SHORTCUTS: Record<string, { key: string; aria: string }> = {
	approve: { key: "Y", aria: "Y" },
	reject: { key: "N", aria: "N" },
	later: { key: "L", aria: "L" },
	delegate: { key: "D", aria: "D" },
};

/*
 * The Button adapter resolves Kumo's primary label color through an inline
 * `--color-white`, which no stylesheet rule can outrank. A disabled secondary
 * action trades the accent pairing for the muted pairing feed-deck.css paints;
 * a disabled primary keeps its label color on a lighter primary fill.
 */
const DISABLED_ACTION_LABEL = {
	"--color-white": "var(--muted-foreground)",
} as CSSProperties;

function DecisionFooterWhy({ view }: { view: DecisionCardView }) {
	const { why, learnedWhy, rail, whyOpen, setWhyOpen, whyTarget } = view;
	return (
		<div className="fd-card-why">
			{why || learnedWhy ? (
				rail ? (
					<DecisionContextSection
						sectionId="why"
						title={decisionText("Why am I seeing this")}
						trigger
						defaultOpen
					>
						{why}
						{learnedWhy && <DecisionLearningWhy explanation={learnedWhy} />}
					</DecisionContextSection>
				) : (
					<Collapsible
						className="fd-why"
						open={whyOpen}
						onOpenChange={setWhyOpen}
					>
						<CollapsibleDefaultTrigger>
							{decisionText("Why am I seeing this?")}
						</CollapsibleDefaultTrigger>
						{whyTarget &&
							createPortal(
								<CollapsibleDefaultContent
									className="text-kumo-subtle"
									keepMounted
								>
									{why}
									{learnedWhy && (
										<DecisionLearningWhy explanation={learnedWhy} />
									)}
								</CollapsibleDefaultContent>,
								whyTarget,
							)}
					</Collapsible>
				)
			) : null}
		</div>
	);
}

export function DecisionFooterActions({
	view,
	children,
}: {
	view: DecisionCardView;
	children: ReactNode;
}) {
	const {
		secureConnection,
		outcomeRow,
		multiOption,
		faceState,
		kind,
		actions,
		editing,
		editAction,
		buttonLabel,
		busy,
		yesNo,
		answer,
		draft,
		stagedOptionId,
		overflowActions,
		suggested,
		highlighted,
		stale,
		approve,
		saving,
		choose,
		rail,
		delegateAction,
		recommended,
		allowEdits,
		disabled,
		setEditing,
		setRevisionsOpen,
		setChangeRequest,
		setFeedbackOpen,
		feedbackAction,
		revision,
		body,
		hasEdits,
		submit,
		deckFooter,
		deckCuration,
	} = view;
	return (
		<div
			data-decision-actions
			data-outcome-row={outcomeRow || undefined}
			data-multi-option={multiOption || undefined}
			className={
				faceState &&
				(kind === "decision" ||
					kind === "adr" ||
					actions.some((action) => action.description))
					? "grid grid-cols-1 gap-3 sm:grid-cols-2"
					: "flex flex-wrap gap-2"
			}
		>
			{actions
				.filter(
					(action) =>
						!(action.intent === "delegate" && action.disabled) &&
						(!editing || !editAction || action.intent === "reject"),
				)
				.map((action) => {
					const label = buttonLabel(action);
					const shortcut = ACTION_SHORTCUTS[action.intent ?? ""];
					const inactive =
						busy ||
						action.disabled ||
						(kind === "question" &&
							!yesNo &&
							action.intent !== "reject" &&
							!answer.trim()) ||
						(editing && !draft.trim());
					const control = (
						<Button
							data-decision-intent={action.intent}
							data-decision-option={
								action.intent !== "later" && action.intent !== "delegate"
									? true
									: undefined
							}
							data-agent-staged={action.id === stagedOptionId ? "" : undefined}
							data-deck-overflow={
								!outcomeRow && overflowActions.includes(action)
									? true
									: undefined
							}
							data-phone-overflow={
								outcomeRow && overflowActions.includes(action)
									? true
									: undefined
							}
							style={
								inactive && action !== approve
									? DISABLED_ACTION_LABEL
									: undefined
							}
							className={
								faceState &&
								(kind === "decision" || kind === "adr" || action.description)
									? "h-auto min-h-11 w-full min-w-0 justify-start whitespace-normal text-left"
									: "min-h-11 grow sm:grow-0"
							}
							data-suggested={action === suggested || undefined}
							data-highlighted={(action === highlighted && !stale) || undefined}
							variant={
								(action === highlighted && !stale) ||
								action.id === stagedOptionId
									? "default"
									: action.intent === "later" || action.intent === "delegate"
										? "ghost"
										: "outline"
							}
							disabled={inactive}
							onClick={() => choose(action)}
						>
							{saving ? (
								decisionText("Saving…")
							) : (
								<span className="grid min-w-0 gap-1 whitespace-normal break-words">
									<span>{label}</span>
								</span>
							)}
						</Button>
					);
					const button = shortcut ? (
						<ShortcutTooltip
							key={action.id}
							label={label}
							shortcut={shortcut.key}
							keyshortcuts={shortcut.aria}
						>
							{control}
						</ShortcutTooltip>
					) : (
						<Fragment key={action.id}>{control}</Fragment>
					);
					return action.intent === "delegate" && rail ? (
						<DecisionContextSection
							key={action.id}
							title="Delegate this choice"
						>
							{button}
						</DecisionContextSection>
					) : (
						button
					);
				})}
			{editing && editAction ? (
				<Button
					disabled={
						busy ||
						editAction.disabled ||
						!draft.trim() ||
						(draft === body && !hasEdits)
					}
					onClick={() => void submit(editAction)}
				>
					{editAction.label}
				</Button>
			) : null}
			{allowEdits && (kind === "outbound" || editAction) && !disabled ? (
				// Change stays on the action row, never in the rail.
				<ShortcutTooltip
					label={decisionText("Change…")}
					shortcut="E"
					keyshortcuts="E"
				>
					<Button
						variant="outline"
						className="min-h-11"
						data-card-change
						disabled={busy}
						onClick={() => setEditing(!editing)}
					>
						{editing
							? decisionText("Preview")
							: outcomeRow
								? decisionText("Change…")
								: decisionText("Change")}
					</Button>
				</ShortcutTooltip>
			) : outcomeRow &&
			  !disabled &&
			  ((revision && !secureConnection) || feedbackAction) ? (
				// No editable draft: Change… asks for changes in a note.
				<Button
					variant="outline"
					className="min-h-11"
					data-card-change
					disabled={busy}
					onClick={() => {
						if (revision && !secureConnection) {
							setRevisionsOpen(true);
							setChangeRequest((value) => value + 1);
						} else setFeedbackOpen(true);
					}}
				>
					{decisionText("Change…")}
				</Button>
			) : null}
			{outcomeRow && !delegateAction && recommended ? (
				<ShortcutTooltip
					label={decisionText("Decide for me")}
					shortcut="D"
					keyshortcuts="D"
				>
					<Button
						variant="ghost"
						className="min-h-11"
						data-decide-for-me
						disabled={busy}
						onClick={() => choose(recommended)}
					>
						{decisionText("Decide for me")}
					</Button>
				</ShortcutTooltip>
			) : null}
			{!actions.some((action) => action.intent === "later") && deckFooter}
			{deckCuration}
			<DecisionFooterWhy view={view} />
			{children}
		</div>
	);
}
