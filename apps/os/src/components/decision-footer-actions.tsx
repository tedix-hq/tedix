import { Fragment, type CSSProperties, type ReactNode } from "react";
import type { DecisionCardView } from "@/components/decision-card-sections";
import type { DecisionCardAction } from "@/components/decision-card-types";
import { ShortcutTooltip } from "@/components/feed-deck-primitives";
import { Button } from "@/components/kumo/button";
import { decisionText } from "@/shared/os-copy-decisions";

/** The card's keydown handler owns these keys; the tooltips only show them. */
const ANSWER_SHORTCUTS: Record<string, string> = { approve: "Y", reject: "N" };

/*
 * The Button adapter resolves Kumo's primary label color through an inline
 * `--color-white`, which no stylesheet rule can outrank. A disabled secondary
 * action trades the accent pairing for the muted pairing feed-deck.css paints;
 * a disabled primary keeps its label color on a lighter primary fill.
 */
const DISABLED_ACTION_LABEL = {
	"--color-white": "var(--muted-foreground)",
} as CSSProperties;

/** Putting a card off or handing it on is not an answer; the "⋯" menu holds those. */
export const isAnswer = (action: DecisionCardAction) =>
	action.intent !== "later" && action.intent !== "delegate";

/** The answers to the question, and nothing else; `children` is the "⋯" menu. */
export function DecisionFooterActions({
	view,
	children,
}: {
	view: DecisionCardView;
	children: ReactNode;
}) {
	const {
		outcomeRow,
		multiOption,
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
		suggested,
		highlighted,
		stale,
		approve,
		saving,
		choose,
		body,
		hasEdits,
		submit,
	} = view;
	return (
		<div
			data-decision-actions
			data-outcome-row={outcomeRow || undefined}
			data-multi-option={multiOption || undefined}
			className="flex flex-wrap gap-2"
		>
			{actions
				.filter(
					(action) =>
						isAnswer(action) &&
						(!editing || !editAction || action.intent === "reject"),
				)
				.map((action) => {
					const label = buttonLabel(action);
					const shortcut = ANSWER_SHORTCUTS[action.intent ?? ""];
					const inactive =
						busy ||
						action.disabled ||
						(kind === "question" &&
							!yesNo &&
							action.intent !== "reject" &&
							!answer.trim()) ||
						(editing && !draft.trim());
					const primary =
						(action === highlighted && !stale) || action.id === stagedOptionId;
					const control = (
						<Button
							data-decision-intent={action.intent}
							data-decision-option
							data-agent-staged={action.id === stagedOptionId ? "" : undefined}
							style={
								inactive && action !== approve
									? DISABLED_ACTION_LABEL
									: undefined
							}
							className="h-auto min-h-11 min-w-0 max-w-full whitespace-normal"
							data-suggested={action === suggested || undefined}
							data-highlighted={(action === highlighted && !stale) || undefined}
							variant={primary ? "default" : "outline"}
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
					return shortcut ? (
						<ShortcutTooltip key={action.id} label={label} shortcut={shortcut}>
							{control}
						</ShortcutTooltip>
					) : (
						<Fragment key={action.id}>{control}</Fragment>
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
			{children}
		</div>
	);
}
