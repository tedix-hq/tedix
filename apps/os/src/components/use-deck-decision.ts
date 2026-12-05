import { useRef, useState } from "react";
import { matchQuery, useQueryClient } from "@tanstack/react-query";
import { removeOptimisticDeckCard } from "@/lib/optimistic-deck-decision";
import {
	osQuery,
	osQueryKeys,
	pendingApprovalsQueryOptions,
} from "@/lib/os-query-options";
import { toast } from "./kumo/toast";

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
	) => {
		return id !== null
			? async (
					write: () => Promise<unknown>,
					options?: { errorShownInline?: boolean; untilSaved?: boolean },
				) => {
					inFlightDecisions.current++;
					setSaving(true);
					const remove = () => {
						setOptimisticIds((ids) => [...ids, id]);
						onSaved();
						return removeOptimisticDeckCard(
							client,
							[
								osQuery.workInteractions.listInbox.key(),
								osQuery.workApprovals.listInbox.key(),
								pendingApprovalsQueryOptions().queryKey,
							],
							id.replace(/^(work-approval:|approval:)/, ""),
						);
					};
					const undo = options?.untilSaved ? undefined : remove();
					try {
						const result = await write();
						if (!undo) remove();
						return result;
					} catch (error) {
						if (undo) {
							undo();
							setOptimisticIds((ids) =>
								ids.filter((pending) => pending !== id),
							);
							onFailed();
						}
						// A removed card can no longer show its own error.
						if (undo || !options?.errorShownInline)
							toast.error(
								error instanceof Error
									? error.message
									: "Your decision could not be saved. Try again.",
							);
						throw error;
					} finally {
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
								osQuery.workAgentSessions.attention.key(),
								osQueryKeys.agentSessionRequests(),
							];
							void client.invalidateQueries({
								predicate: (query) =>
									keys.some((queryKey) => matchQuery({ queryKey }, query)),
							});
						}
					}
				}
			: null;
	};
	return { optimisticIds, saving, forCard };
}
