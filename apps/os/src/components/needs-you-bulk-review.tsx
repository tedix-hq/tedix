import { useState } from "react";
import type * as z from "zod";
import type { DeckRetirementResultSchema } from "@tedix/api-contract/schemas/deck-curation";
import { osApi } from "@/lib/api";
import { germanCopy } from "@/shared/os-copy-de";
import { useRefreshDecisionLists } from "./decision-card-answer";
import { Button } from "./kumo/button";
import { Checkbox } from "./kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "./kumo/dialog";
import { Text } from "./kumo/text";

type ReviewCard = {
	title: string;
	reviewTarget?: { requestId: string; expectedRequestVersion: number };
};
type UndoTarget = z.infer<typeof DeckRetirementResultSchema>["undo"];
type Choice = "reviewed" | "not_useful";
const selectionLimit = 20;

export function useNeedsYouBulkReview(rows: ReviewCard[]) {
	const [selection, setSelection] = useState<Record<string, number>>({});
	const [preview, setPreview] = useState<{
		choice: Choice;
		cards: ReviewCard[];
	}>();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [undoTargets, setUndoTargets] = useState<UndoTarget[]>([]);
	const [message, setMessage] = useState("");
	const [failedTitles, setFailedTitles] = useState<string[]>([]);
	const refresh = useRefreshDecisionLists();
	const selected = rows.filter(
		({ reviewTarget: target }) =>
			target && selection[target.requestId] === target.expectedRequestVersion,
	);

	const checkbox = ({ title, reviewTarget: target }: ReviewCard) => {
		if (!target) return null;
		const checked =
			selection[target.requestId] === target.expectedRequestVersion;
		return (
			<Checkbox
				aria-label={germanCopy(`Select ${title}`, `${title} auswählen`)}
				checked={checked}
				disabled={busy || (!checked && selected.length >= selectionLimit)}
				onCheckedChange={(next) =>
					setSelection((current) => ({
						...current,
						[target.requestId]: next ? target.expectedRequestVersion : 0,
					}))
				}
			/>
		);
	};

	const previewChoice = (choice: Choice) => {
		setPreview({ choice, cards: selected });
		setOpen(true);
	};
	const save = async () => {
		if (!preview || busy) return;
		setBusy(true);
		const saved: UndoTarget[] = [];
		const failed: string[] = [];
		for (const { title, reviewTarget } of preview.cards) {
			if (!reviewTarget) continue;
			try {
				const result = await osApi.attention.retireDeckCard({
					...reviewTarget,
					reason: preview.choice,
					note: preview.choice === "reviewed" ? "Reviewed" : "Not useful",
				});
				saved.push(result.undo);
			} catch {
				failed.push(title);
			}
		}
		if (saved.length) setUndoTargets((current) => [...current, ...saved]);
		setMessage(
			preview.choice === "reviewed"
				? germanCopy(
						`Marked as reviewed: ${saved.length}`,
						`Als geprüft markiert: ${saved.length}`,
					)
				: germanCopy(
						`Marked as not useful: ${saved.length}`,
						`Als nicht hilfreich markiert: ${saved.length}`,
					),
		);
		setFailedTitles(failed);
		setSelection({});
		setOpen(false);
		await refresh();
		setBusy(false);
	};
	const undo = async () => {
		if (busy) return;
		setBusy(true);
		const failed: UndoTarget[] = [];
		for (const target of undoTargets) {
			try {
				await osApi.workInteractions.reviseCard(target);
			} catch {
				failed.push(target);
			}
		}
		setMessage(
			germanCopy(
				`Restored to Needs you: ${undoTargets.length - failed.length}`,
				`Zurück in „Wartet auf dich“: ${undoTargets.length - failed.length}`,
			),
		);
		setFailedTitles([]);
		setUndoTargets(failed);
		if (failed.length)
			setMessage(
				(text) =>
					`${text}. ${germanCopy(`Could not restore: ${failed.length}`, `Wiederherstellung fehlgeschlagen: ${failed.length}`)}`,
			);
		await refresh();
		setBusy(false);
	};

	return {
		checkbox,
		controls: (
			<>
				<div
					hidden={!selected.length && !message && !undoTargets.length}
					className="sticky bottom-0 z-10 grid justify-items-start gap-2 rounded-lg bg-kumo-base p-3 shadow-sm"
				>
					{selected.length > 0 && (
						<div className="flex flex-wrap items-center gap-2 border-b border-kumo-hairline pb-3">
							<Text role="label">
								{germanCopy(
									`${selected.length} selected`,
									`${selected.length} ausgewählt`,
								)}
							</Text>
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => previewChoice("reviewed")}
							>
								{germanCopy("Mark reviewed", "Als geprüft markieren")}
							</Button>
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => previewChoice("not_useful")}
							>
								{germanCopy("Mark not useful", "Als nicht hilfreich markieren")}
							</Button>
							<Button
								variant="ghost"
								disabled={busy}
								onClick={() => setSelection({})}
							>
								{germanCopy("Clear selection", "Auswahl aufheben")}
							</Button>
						</div>
					)}
					<div role="status" className="empty:hidden">
						{message && <Text role="label">{message}</Text>}
						{failedTitles.length > 0 && (
							<Text as="p" tone="error">
								{germanCopy(
									"Could not save. Check these cards individually:",
									"Speichern fehlgeschlagen. Prüfe diese Karten einzeln:",
								)}{" "}
								{failedTitles.join("; ")}
							</Text>
						)}
					</div>
					{undoTargets.length > 0 && (
						<Button
							variant="outline"
							disabled={busy}
							onClick={() => void undo()}
						>
							{germanCopy(
								`Undo filing (${undoTargets.length})`,
								`Ablage rückgängig machen (${undoTargets.length})`,
							)}
						</Button>
					)}
				</div>
				<Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
					<DialogContent size="sm">
						<DialogHeader>
							<DialogTitle>
								{preview?.choice === "reviewed"
									? germanCopy(
											"Mark selected cards reviewed?",
											"Ausgewählte Karten als geprüft markieren?",
										)
									: germanCopy(
											"Mark selected cards not useful?",
											"Ausgewählte Karten als nicht hilfreich markieren?",
										)}
							</DialogTitle>
							<DialogDescription>
								{preview?.choice === "reviewed"
									? germanCopy(
											"Records “Reviewed” on each card below.",
											"Speichert „Geprüft“ für jede Karte unten.",
										)
									: germanCopy(
											"Records “Not useful” on each card below.",
											"Speichert „Nicht hilfreich“ für jede Karte unten.",
										)}{" "}
								{germanCopy(
									"These cards leave Needs you. No reply is sent and no card action runs. You can undo the filing.",
									"Diese Karten verschwinden aus „Wartet auf dich“. Es wird keine Antwort gesendet und keine Aktion ausgeführt. Du kannst die Ablage rückgängig machen.",
								)}
							</DialogDescription>
						</DialogHeader>
						<ul className="list-disc ps-5 type-tedix-body">
							{preview?.cards.map((card) => (
								<li
									key={card.reviewTarget?.requestId}
									className="wrap-break-word"
								>
									{card.title}
								</li>
							))}
						</ul>
						<DialogFooter>
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => setOpen(false)}
							>
								{germanCopy("Cancel", "Abbrechen")}
							</Button>
							<Button
								loading={busy}
								disabled={busy}
								onClick={() => void save()}
							>
								{germanCopy("Save review", "Prüfung speichern")}
							</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
			</>
		),
	};
}
