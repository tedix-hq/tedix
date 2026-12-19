import { Fragment, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { DecisionCardView } from "@/components/decision-card-sections";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { DecisionContextSection } from "@/components/decision-context-section";
import { DecisionLearningWhy } from "@/components/decision-learning-context";
import { ShortcutTooltip } from "@/components/feed-deck-primitives";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { DotsThree } from "@phosphor-icons/react";
import { CardFooter } from "@/components/kumo/card";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";

/** The card's keydown handler below owns these keys; the tooltips only show them. */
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

/** Row controls the phone overflow menu presses on the person's behalf. */
const QUIET_CONTROLS = {
	later: "[data-deck-later]",
	notUseful: "[data-deck-not-useful] > button",
	why: ".fd-card-why button",
	steward: "[data-deck-steward]",
} as const;

export function DecisionFooter({ view }: { view: DecisionCardView }) {
	const {
		footer,
		saved,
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
		why,
		learnedWhy,
		whyOpen,
		setWhyOpen,
		whyTarget,
		painted,
		revisionsOpen,
		feedbackOpen,
		actionLabel,
	} = view;
	const [quiet, setQuiet] = useState({
		later: false,
		notUseful: false,
		why: false,
		steward: false,
	});
	const quietControl = (name: keyof typeof QUIET_CONTROLS) =>
		footer.current?.querySelector<HTMLElement>(QUIET_CONTROLS[name]) ?? null;
	return (
		<>
			{!saved && !secureConnection && (
				<CardFooter ref={footer}>
					{" "}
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
										data-agent-staged={
											action.id === stagedOptionId ? "" : undefined
										}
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
											(kind === "decision" ||
												kind === "adr" ||
												action.description)
												? "h-auto min-h-11 w-full min-w-0 justify-start whitespace-normal text-left"
												: "min-h-11 grow sm:grow-0"
										}
										data-suggested={action === suggested || undefined}
										data-highlighted={
											(action === highlighted && !stale) || undefined
										}
										variant={
											(action === highlighted && !stale) ||
											action.id === stagedOptionId
												? "default"
												: action.intent === "later" ||
													  action.intent === "delegate"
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
										{learnedWhy && (
											<DecisionLearningWhy explanation={learnedWhy} />
										)}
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
						{(overflowActions.length > 0 ||
							(!disabled && !secureConnection) ||
							deckFooter ||
							deckCuration ||
							why ||
							learnedWhy ||
							faceState?.onOpenSettings) &&
							// The menu attaches on the render after the card appears;
							// until then the same button shows in its place.
							(!painted ? (
								<Button
									variant="ghost"
									size="icon"
									className="fd-action-more !min-w-11"
									aria-label={decisionText("More actions")}
									disabled={busy}
								>
									<DotsThree aria-hidden weight="bold" size={20} />
								</Button>
							) : (
								<DropdownMenu
									onOpenChange={(open) => {
										if (open)
											setQuiet({
												later: Boolean(quietControl("later")),
												notUseful: Boolean(quietControl("notUseful")),
												why: Boolean(quietControl("why")),
												steward: Boolean(quietControl("steward")),
											});
									}}
								>
									<DropdownMenuTrigger
										render={
											<Button
												variant="ghost"
												size="icon"
												className="fd-action-more !min-w-11"
												aria-label={decisionText("More actions")}
												disabled={busy}
											/>
										}
									>
										<DotsThree aria-hidden weight="bold" size={20} />
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										{overflowActions.map((action) => (
											<DropdownMenuItem
												key={action.id}
												disabled={action.disabled}
												onClick={() => choose(action)}
											>
												{actionLabel(action)}
											</DropdownMenuItem>
										))}
										{revision && !secureConnection && (
											<DropdownMenuItem
												onClick={() => setRevisionsOpen((open) => !open)}
											>
												{decisionText(
													revisionsOpen
														? "Hide versions"
														: "Versions and changes",
												)}
											</DropdownMenuItem>
										)}
										{!disabled && !secureConnection && !feedbackOpen && (
											<DropdownMenuItem onClick={() => setFeedbackOpen(true)}>
												{decisionText("Give feedback")}
											</DropdownMenuItem>
										)}
										{quiet.steward && (
											<DropdownMenuItem
												onClick={() => quietControl("steward")?.click()}
											>
												{decisionText("Let the CTO tedi decide")}
											</DropdownMenuItem>
										)}
										{quiet.later && !outcomeRow && (
											<DropdownMenuItem
												onClick={() => quietControl("later")?.click()}
											>
												{decisionText("Later")}
											</DropdownMenuItem>
										)}
										{quiet.notUseful &&
											!overflowActions.some(
												(action) =>
													actionLabel(action) ===
													OS_COPY.decisionDeck.notUseful.button,
											) && (
												<DropdownMenuItem
													onClick={() => quietControl("notUseful")?.click()}
												>
													{OS_COPY.decisionDeck.notUseful.button}
												</DropdownMenuItem>
											)}
										{quiet.why && (
											<DropdownMenuItem
												onClick={() => quietControl("why")?.click()}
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
							))}
					</div>
				</CardFooter>
			)}
		</>
	);
}
