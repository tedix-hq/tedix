import { useQueryClient } from "@tanstack/react-query";
import {
	useCallback,
	useEffect,
	useRef,
	type Dispatch,
	type SetStateAction,
} from "react";
import type {
	CardActionKind,
	CardReviewSource,
} from "@tedix/api-contract/schemas/os-card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import {
	DEFAULT_RESULT_COLUMN,
	needsOrganise,
	resultParts,
	runParams,
} from "@tedix/api-contract/utils/card-review-run";
import type { CardReviewActionResult } from "@/components/card-review-webmcp-tools";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { NeedsAccess } from "./card-review-panels";
import { waitForCardOutcome } from "./card-review-sheet-writes";
import type { Tally, UndoEntry } from "./card-review-state";

export type RunResult = { number: string; label: string; result: string };

const closedView = { ok: false, error: "Card review was closed" } as const;

/**
 * run_skill Do it: start the source's skill on this card at once, then show
 * what it did. The run writes the outcome and, when it worked, the done
 * column, so the card leaves the queue by itself.
 */
export function useCardReviewRunAction(setters: {
	setBusy: (busy: boolean) => void;
	setRunning: (key: string | null) => void;
	setNeedsAccess: (access: NeedsAccess | null) => void;
	setLastResult: (result: RunResult | null) => void;
	setUndo: (undo: UndoEntry | null) => void;
	setTally: Dispatch<SetStateAction<Tally>>;
}) {
	const queryClient = useQueryClient();
	const view = useRef<AbortController | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		view.current = controller;
		return () => controller.abort();
	}, []);
	const { setBusy, setRunning, setNeedsAccess, setLastResult, setUndo } =
		setters;
	const { setTally } = setters;
	return useCallback(
		async (
			current: ReviewCard,
			from: CardReviewSource,
			kind: CardActionKind,
			label: string,
			reason: string,
		): Promise<CardReviewActionResult> => {
			const signal = view.current?.signal;
			if (!signal || signal.aborted) return closedView;
			const run = from.run;
			if (!run) return { ok: false, error: "This source has no run settings" };
			setBusy(true);
			setRunning(current.key);
			setNeedsAccess(null);
			try {
				const started = await osApi.osWorkspaces.schedules.runNow({
					workspaceId: from.workspaceId,
					skillId: run.skillId,
					params: runParams(from, current, kind, reason),
					...(needsOrganise(kind) ? { needs: "organise" as const } : {}),
					idempotencyKey: crypto.randomUUID(),
				});
				if (signal.aborted) return closedView;
				if (started.status === "needs_access") {
					const providerName = started.providerName ?? "account";
					setNeedsAccess({
						cardKey: current.key,
						workspaceId: from.workspaceId,
						resourceId: started.resourceId,
						providerName,
						label,
						reason,
					});
					return {
						ok: false,
						needsAccess: true,
						error: started.resourceId
							? `Allow organising first: Tedix can read your ${providerName} but not change it yet. Choose Allow organising, and ${label} runs right after.`
							: `Allow organising first: attach your ${providerName} to this workspace, then choose ${label} again.`,
					};
				}
				const result =
					(await waitForCardOutcome(
						queryClient,
						current.outputId,
						current.rowIndex,
						from.columns.result ?? DEFAULT_RESULT_COLUMN,
						signal,
					)) ?? "Still working; the outcome will show on the card";
				if (signal.aborted) return closedView;
				const parts = resultParts(result);
				setLastResult({ number: current.number, label, result });
				setUndo(null);
				if (parts.failed) {
					toast.error(`${label}: not done`, { description: result });
					return { ok: false, error: result };
				}
				setTally((t) => ({ ...t, doIt: t.doIt + 1 }));
				toast.success(`${label}: ${parts.text}`);
				return { ok: true, result };
			} catch (error) {
				if (signal.aborted) return closedView;
				const message = errorMessage(error, "Try again in a moment.");
				toast.error(`${label} did not start`, { description: message });
				return { ok: false, error: `${label} did not start: ${message}` };
			} finally {
				if (!signal.aborted) {
					setBusy(false);
					setRunning(null);
				}
			}
		},
		[
			queryClient,
			setBusy,
			setRunning,
			setNeedsAccess,
			setLastResult,
			setUndo,
			setTally,
		],
	);
}
