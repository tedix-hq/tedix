import { useState } from "react";
import { DotsThree } from "@phosphor-icons/react";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { DecisionFooterActions } from "@/components/decision-footer-actions";
import { Button } from "@/components/kumo/button";
import { CardFooter } from "@/components/kumo/card";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";

/** Row controls the phone overflow menu presses on the person's behalf. */
const QUIET_CONTROLS = {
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
		faceState,
		busy,
		overflowActions,
		choose,
		disabled,
		setRevisionsOpen,
		setFeedbackOpen,
		revision,
		deckFooter,
		deckCuration,
		why,
		learnedWhy,
		painted,
		revisionsOpen,
		feedbackOpen,
		actionLabel,
	} = view;
	const [quiet, setQuiet] = useState({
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
					<DecisionFooterActions view={view}>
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
										{view.allowEdits &&
										(view.kind === "outbound" || view.editAction) &&
										!disabled ? (
											<DropdownMenuItem
												disabled={busy}
												onClick={() => view.setEditing(!view.editing)}
											>
												{decisionText(view.editing ? "Preview" : "Change…")}
											</DropdownMenuItem>
										) : outcomeRow &&
										  !disabled &&
										  ((revision && !secureConnection) ||
												view.feedbackAction) ? (
											<DropdownMenuItem
												disabled={busy}
												onClick={() => {
													if (revision) {
														setRevisionsOpen(true);
														view.setChangeRequest((value) => value + 1);
													} else setFeedbackOpen(true);
												}}
											>
												{decisionText("Change…")}
											</DropdownMenuItem>
										) : null}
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
					</DecisionFooterActions>
				</CardFooter>
			)}
		</>
	);
}
