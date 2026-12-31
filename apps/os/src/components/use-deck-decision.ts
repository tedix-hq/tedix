import { useEffect, useRef, useState } from "react";
import { matchQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	removeOptimisticDeckCard,
	type DeckDecisionWriteOptions,
} from "@/lib/optimistic-deck-decision";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { pendingApprovalsQueryOptions } from "@/lib/query-options/approvals";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { workRefreshOptions } from "@/lib/work-refresh";
import { toast } from "./kumo/toast";

export function useReconcileDeckRequest(openRequestId: string | undefined) {
	const client = useQueryClient();
	const { data: checkedRequest } = useQuery({
		...workInteractionDetailQueryOptions(openRequestId ?? ""),
		...workRefreshOptions,
		enabled: !!openRequestId,
	});
	useEffect(() => {
		if (
			!openRequestId ||
			checkedRequest?.request.id !== openRequestId ||
			checkedRequest.effectiveState === "open"
		)
			return;
		removeOptimisticDeckCard(
			client,
			[osQuery.workInteractions.listInbox.key({ input: { states: ["open"] } })],
			openRequestId,
		);
	}, [openRequestId, checkedRequest, client]);
}

export function useDeckDecision() {
	const client = useQueryClient();
	const [optimisticIds, setOptimisticIds] = useState<string[]>([]);
	const inFlightDecisions = useRef(0);
	const [saving, setSaving] = useState(false);
	/**
	 * The card leaves the queue as soon as the person decides, so the next card
	 * shows without waiting for the save. A failed save puts back only that card
	 * (`onFailed`); its unsaved text survives in the Deck draft store. A
	 * confirmation sheet passes `untilSaved` so it can show progress and failures.
	 */
	const forCard = (
		id: string | null,
		onSaved: () => void,
		onFailed: () => void,
		onConfirmed: (
			answer: NonNullable<DeckDecisionWriteOptions["answer"]>,
			result: unknown,
		) => void,
	) => {
		return id !== null
			? async (
					write: () => Promise<unknown>,
					options?: DeckDecisionWriteOptions,
				) => {
					inFlightDecisions.current++;
					setSaving(true);
					const advance = () => {
						setOptimisticIds((ids) => [...ids, id]);
						onSaved();
					};
					const removeFromCache = () =>
						removeOptimisticDeckCard(
							client,
							[
								osQuery.workInteractions.listInbox.key(),
								osQuery.workApprovals.listInbox.key(),
								pendingApprovalsQueryOptions().queryKey,
							],
							id.replace(/^(work-approval:|approval:)/, ""),
						);
					const optimistic = !options?.untilSaved;
					let undo: (() => void) | undefined;
					let timer: ReturnType<typeof setTimeout> | undefined;
					let frame: number | undefined;
					if (optimistic) {
						advance();
						// The Deck already hides this id. Give it a frame before
						// updating all the other inbox observers and projections.
						frame = requestAnimationFrame(() => {
							timer = setTimeout(() => {
								undo = removeFromCache();
							}, 0);
						});
					}
					try {
						const result = await write();
						if (!optimistic) advance();
						if (!undo) removeFromCache();
						if (options?.answer) onConfirmed(options.answer, result);
						return result;
					} catch (error) {
						if (optimistic) {
							undo?.();
							setOptimisticIds((ids) =>
								ids.filter((pending) => pending !== id),
							);
							onFailed();
						}
						if (!options?.errorShownInline)
							toast.error(
								errorMessage(
									error,
									"Your decision could not be saved. Try again.",
								),
							);
						throw error;
					} finally {
						if (frame !== undefined) cancelAnimationFrame(frame);
						clearTimeout(timer);
						if (--inFlightDecisions.current === 0) {
							setSaving(false);
							const keys = [
								osQuery.workInteractions.key(),
								osQuery.workApprovals.key(),
								osQueryKeys.approvals(),
								osQueryKeys.approvalRules(),
								osQuery.learningFeedback.key(),
								osQuery.workItems.key(),
								osQuery.workFleet.key(),
								osQuery.workScheduler.key(),
								osQueryKeys.agentSessionRequests(),
							];
							void client.invalidateQueries({
								predicate: (query) =>
									keys.some((queryKey) => matchQuery({ queryKey }, query)),
							});
							void client.invalidateQueries(
								{ queryKey: osQuery.workAgentSessions.attention.key() },
								{ cancelRefetch: false },
							);
						}
					}
				}
			: null;
	};
	return { optimisticIds, saving, forCard };
}
