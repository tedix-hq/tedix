import { useState, type ReactNode } from "react";
import { DeckHelpersContext } from "@/components/deck-presentation-context";
import { DeckNotUseful } from "@/components/deck-not-useful";
import { Button } from "@/components/kumo/button";
import { DateTimePicker } from "@/components/kumo/date-picker";
import {
	Dialog,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogContent,
} from "@/components/kumo/dialog";
import {
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionDeck } from "./use-decision-deck";

function tomorrowMorning(now = new Date()) {
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(9, 0, 0, 0);
	return tomorrow;
}

/**
 * What a person can do with a deck card besides answering it: put it off, hand
 * it on or say it does not belong here. The card lists these in its "⋯" menu,
 * apart from the answers, and shows their follow-up above the answer row.
 */
export function DeckCardHelpers({
	deck,
	selected,
	children,
}: {
	deck: DecisionDeck;
	selected: NonNullable<DecisionDeck["selected"]>;
	children: ReactNode;
}) {
	const { mode, saving, client, current, later, clearFocusCard, setIndex } =
		deck;
	const [notUsefulOpen, setNotUsefulOpen] = useState(false);
	const [snoozeOpen, setSnoozeOpen] = useState(false);
	const [until, setUntil] = useState<Date | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const request = selected.row?.request;
	// A covering teammate only answers; putting the card away stays with its owner.
	const live =
		mode === "decide" &&
		!selected.row?.cover?.covering &&
		!(
			request?.creatorType === "system" &&
			request.metadata.source === "lane-failure-limit"
		)
			? request
			: undefined;
	const steward =
		live?.kind === "question" && live.metadata.approvalOperation === undefined
			? live
			: undefined;

	async function putAway(
		action: () => Promise<unknown>,
		failure: (error: unknown) => string,
	) {
		if (pending) return;
		setPending(true);
		setError("");
		try {
			await action();
			setSnoozeOpen(false);
			clearFocusCard();
			setIndex(0);
			await client.invalidateQueries({
				queryKey: osQuery.workInteractions.key(),
			});
		} catch (failed) {
			setError(failure(failed));
		} finally {
			setPending(false);
		}
	}
	const snooze = (request: NonNullable<typeof live>, at: Date) =>
		void putAway(
			() =>
				osApi.workInteractions.snooze({
					requestId: request.id,
					expectedVersion: request.version,
					until: at.toISOString(),
				}),
			() => decisionText("Could not snooze this card. Refresh and try again."),
		);
	const handToSteward = (request: NonNullable<typeof live>) =>
		void putAway(
			() =>
				osApi.workInteractions.delegateToSteward({
					requestId: request.id,
					expectedRequestVersion: request.version,
					reason: selected.priority.reason,
				}),
			(failed) =>
				failed instanceof Error && /steward|only you/i.test(failed.message)
					? failed.message
					: decisionText(
							"Could not hand this to the CTO tedi. Refresh and try again.",
						),
		);
	const notNow =
		mode !== "history" &&
		!current?.options.some((option) => option.intent === "later");

	return (
		<DeckHelpersContext.Provider
			value={{
				menu: (
					<>
						{notNow && (
							<DropdownMenuItem onClick={() => later?.()}>
								{decisionText("Not now")}
							</DropdownMenuItem>
						)}
						{live && (
							<>
								<DropdownMenuItem
									disabled={pending}
									onClick={() => snooze(live, tomorrowMorning())}
								>
									{decisionText("Snooze until tomorrow")}
								</DropdownMenuItem>
								<DropdownMenuItem
									disabled={pending}
									onClick={() => setSnoozeOpen(true)}
								>
									{decisionText("Snooze until…")}
								</DropdownMenuItem>
								<DropdownMenuSeparator />
							</>
						)}
						{steward && (
							<DropdownMenuItem
								disabled={pending}
								onClick={() => handToSteward(steward)}
							>
								{decisionText("Let the CTO tedi decide")}
							</DropdownMenuItem>
						)}
						{live && (
							<DropdownMenuItem
								disabled={saving}
								onClick={() => setNotUsefulOpen(true)}
							>
								{OS_COPY.decisionDeck.notUseful.button}
							</DropdownMenuItem>
						)}
					</>
				),
				panel: (
					<>
						{live && (
							<DeckNotUseful
								request={live}
								disabled={saving}
								open={notUsefulOpen}
								onOpenChange={setNotUsefulOpen}
								onSaved={deck.recordSave}
							/>
						)}
						{error && !snoozeOpen && (
							<p role="alert" className="text-kumo-danger">
								{error}
							</p>
						)}
						<Dialog open={snoozeOpen} onOpenChange={setSnoozeOpen}>
							<DialogContent size="sm">
								<DialogHeader>
									<DialogTitle>{decisionText("Snooze until…")}</DialogTitle>
								</DialogHeader>
								<DateTimePicker
									aria-label={decisionText("Snooze until")}
									value={until}
									onChange={setUntil}
									disabled={pending}
								/>
								{error && (
									<p role="alert" className="text-kumo-danger">
										{error}
									</p>
								)}
								<DialogFooter>
									<Button
										variant="outline"
										onClick={() => setSnoozeOpen(false)}
									>
										{decisionText("Cancel")}
									</Button>
									<Button
										disabled={
											pending || !until || until.getTime() <= Date.now()
										}
										onClick={() => {
											if (live && until) snooze(live, until);
										}}
									>
										{decisionText("Snooze until chosen time")}
									</Button>
								</DialogFooter>
							</DialogContent>
						</Dialog>
					</>
				),
			}}
		>
			{children}
		</DeckHelpersContext.Provider>
	);
}
