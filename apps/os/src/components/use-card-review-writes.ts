import { useQueryClient } from "@tanstack/react-query";
import { useCallback, type Dispatch, type SetStateAction } from "react";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import type { PendingRule } from "@tedix/api-contract/utils/card-review-sheet";
import type { CardReviewActionResult } from "@/components/card-review-webmcp-tools";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { writeCardSheetRow } from "./card-review-sheet-writes";
import type {
	Cell,
	DecidedEntry,
	Tally,
	VerdictWrite,
} from "./card-review-state";

/** Sheet writes of the card review: verdict rows, their undo, and rule decisions. */
export function useCardReviewWrites({
	sources,
	setBusy,
	setTally,
	setDecided,
}: {
	sources: CardReviewSource[];
	setBusy: (busy: boolean) => void;
	setTally: Dispatch<SetStateAction<Tally>>;
	setDecided: Dispatch<SetStateAction<DecidedEntry[]>>;
}) {
	const queryClient = useQueryClient();

	/** Write named cells of one sheet row, retrying once on a concurrent edit. */
	const writeRow = useCallback(
		(
			outputId: string,
			rowIndex: number,
			cellsByColumn: Record<string, Cell>,
			note: string,
		) =>
			writeCardSheetRow(queryClient, outputId, rowIndex, cellsByColumn, note),
		[queryClient],
	);

	/** Put back the cells a verdict replaced and correct its learning event. */
	const revertVerdict = useCallback(
		async (
			entry: VerdictWrite,
			note: string,
		): Promise<{ ok: true } | { ok: false; error: string }> => {
			setBusy(true);
			try {
				await writeRow(entry.outputId, entry.rowIndex, entry.previous, note);
				if (entry.learningEventId) {
					await osApi.learningFeedback.correct({
						eventId: entry.learningEventId,
						clientEventId: crypto.randomUUID(),
					});
					void queryClient.invalidateQueries({
						queryKey: osQuery.learningFeedback.key(),
					});
				}
				const counted = entry.counted;
				if (counted)
					setTally((t) => ({ ...t, [counted]: Math.max(0, t[counted] - 1) }));
				setDecided((entries) =>
					entries.filter(
						(item) =>
							item.outputId !== entry.outputId ||
							item.rowIndex !== entry.rowIndex,
					),
				);
				return { ok: true };
			} catch (error) {
				return {
					ok: false,
					error:
						error instanceof Error ? error.message : "Try again in a moment.",
				};
			} finally {
				setBusy(false);
			}
		},
		[writeRow, queryClient, setBusy, setTally, setDecided],
	);

	const decideRule = useCallback(
		async (
			rule: PendingRule,
			status: "accepted" | "rejected",
		): Promise<CardReviewActionResult> => {
			const statusColumn = sources[rule.sourceIndex]?.rules?.statusColumn;
			if (!statusColumn)
				return { ok: false, error: "This source has no rules sheet" };
			try {
				await writeRow(
					rule.outputId,
					rule.rowIndex,
					{ [statusColumn]: status },
					`Card review: rule ${rule.id} ${status}`,
				);
				return { ok: true };
			} catch (error) {
				const message =
					error instanceof Error ? error.message : "Try again in a moment.";
				toast.error("The rule was not updated", { description: message });
				return { ok: false, error: `The rule was not updated: ${message}` };
			}
		},
		[sources, writeRow],
	);

	return { writeRow, revertVerdict, decideRule };
}
