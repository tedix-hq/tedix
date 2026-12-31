import { asRecord } from "@tedix/api-contract/utils/is-record";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
	isRequesterOnlyOwnerToolFailure,
	isRetryableOwnerToolExecution,
	type OwnerToolExecutionRecord,
	parseOwnerToolExecution,
} from "@tedix/api-contract/utils/owner-tool-execution";
import { useState } from "react";
import { osApi, osChatMutationApi } from "@/lib/api";
import { MCP_TOOL_CALL } from "@/lib/mcp-approval-context";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	homeRunSetQueryOptions,
	pendingHomeDelegationsQueryOptions,
} from "@/lib/query-options/home";
import type { ApprovalListItem } from "./approval-inbox-items";
import { useApprovalInboxQueries } from "./approval-inbox-queries";

const APPROVED_NOTE = "Approved in Tedix OS after reading the request.";
const REJECTED_NOTE = "Rejected in Tedix OS after reading the request.";

export type ApprovalChoice = "approved" | "rejected" | "recommended";

/** The confirmation a person reads after a decision is recorded. */
export type ApprovalOutcome = {
	approvalId?: string;
	status: "approved" | "rejected";
	count: number;
	title: string;
	message: string;
};

function sentence(text: string) {
	const trimmed = text.trimEnd();
	return /[.!?…。！？]$/.test(trimmed) ? trimmed : trimmed + ".";
}

/**
 * What to tell the person who decided. An approved tool call ran during the
 * decision, so its recorded result ("Done" / "Failed") replaces the promise;
 * a failed platform-side run points at Activity, where it can be tried again.
 */
function approvalOutcome(
	row: readonly ApprovalListItem[],
	status: "approved" | "rejected",
	executions: readonly (OwnerToolExecutionRecord | null)[] = [],
): ApprovalOutcome {
	const item = row[0]!;
	const count = row.length;
	const subject = sentence(
		count > 1 ? `${count} requests: ${item.title}` : item.title,
	);
	const base = {
		status,
		count,
		title: item.title,
		approvalId:
			count === 1 && item.target.plane === "runtime"
				? item.target.approvalId
				: undefined,
	};
	if (status === "rejected")
		return {
			...base,
			message:
				count === 1 ? "Request rejected." : `Rejected ${count} requests.`,
		};
	const ran = executions.filter(
		(execution): execution is OwnerToolExecutionRecord => execution !== null,
	);
	if (ran.length === 0)
		return {
			...base,
			message: count === 1 ? item.afterApprove : `Approved ${count} requests.`,
		};
	const failed = ran.filter((execution) => execution.status === "failed");
	if (
		failed.length === 0 &&
		ran.some((execution) => execution.status !== "executed")
	)
		return {
			...base,
			message: `Approved: ${subject} Queued or running; Tedix will retry tool limits automatically.`,
		};
	if (failed.length === 0) {
		const summary = count === 1 ? ran[0]?.summary : undefined;
		return {
			...base,
			message: `Done: ${subject}${summary ? ` ${sentence(summary)}` : ""}`,
		};
	}
	const error = failed[0]?.error;
	const retry = failed.some(isRetryableOwnerToolExecution)
		? " Try again under History."
		: failed.some(isRequesterOnlyOwnerToolFailure)
			? ` ${item.tedi?.name ?? "The agent that asked"} has to send it again.`
			: " Request a new approval.";
	return {
		...base,
		message: `Failed: ${
			count > 1
				? `${failed.length} of ${count} requests: ${sentence(item.title)}`
				: subject
		}${error ? ` ${sentence(error)}` : ""}${retry}`,
	};
}

/**
 * Everything waiting on the signed-in person, with one-call decisions.
 * `conversationId` adds the Home holds of the open conversation.
 * `workspaceId` also reads what waits in that one workspace (`workspace` in
 * the result); the open conversation is taken to belong to it.
 */
export function useApprovalInbox({
	conversationId = null,
	workspaceId = null,
	focusApprovalId,
	showExpired = false,
}: {
	conversationId?: string | null;
	workspaceId?: string | null;
	focusApprovalId?: string;
	showExpired?: boolean;
} = {}) {
	const queryClient = useQueryClient();
	const reads = useApprovalInboxQueries({
		conversationId,
		workspaceId,
		focusApprovalId,
		showExpired,
	});

	const respondHome = useMutation({
		mutationFn: ({
			runId,
			decision,
			delegateRecommendation,
		}: {
			runId: string;
			decision: "approve" | "reject";
			delegateRecommendation?: boolean;
		}) =>
			osChatMutationApi.kernelRuntime.respondApproval({
				runId,
				decision,
				delegateRecommendation,
			}),
	});
	const resolveRuntime = useMutation({
		mutationFn: ({
			id,
			status,
			reason,
			delegateRecommendation,
		}: {
			id: string;
			status: "approved" | "rejected";
			reason?: string;
			delegateRecommendation?: boolean;
		}) =>
			osApi.tediApprovals.resolve({
				id,
				status,
				delegateRecommendation,
				resolution:
					status === "approved" ? APPROVED_NOTE : (reason ?? REJECTED_NOTE),
			}),
	});
	const clearExpired = useMutation({
		mutationFn: () => osApi.tediApprovals.clearExpired({}),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const [pendingKeys, setPendingKeys] = useState<readonly string[]>([]);
	const [outcome, setOutcome] = useState<ApprovalOutcome | null>(null);
	const [error, setError] = useState<unknown>(null);

	async function refresh() {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
			queryClient.invalidateQueries({
				queryKey: pendingHomeDelegationsQueryOptions().queryKey,
			}),
			workspaceId !== null
				? queryClient.invalidateQueries({
						queryKey: pendingHomeDelegationsQueryOptions(workspaceId).queryKey,
					})
				: null,
			conversationId !== null
				? queryClient.invalidateQueries({
						queryKey: homeRunSetQueryOptions(conversationId).queryKey,
					})
				: null,
		]);
	}

	function decideOne(
		item: ApprovalListItem,
		choice: ApprovalChoice,
		reason?: string,
	) {
		if (item.resolution?.kind === "recording")
			return Promise.reject(
				new Error("A decision on this request is still being recorded"),
			);
		// An unfinished recorded decision can only be finished, never reversed.
		const status =
			item.resolution?.kind === "finish"
				? item.resolution.decision === "approve"
					? "approved"
					: "rejected"
				: choice === "recommended"
					? item.recommendation
					: choice;
		const delegateRecommendation =
			(choice === "recommended" && !item.resolution) || undefined;
		return item.target.plane === "home"
			? respondHome.mutateAsync({
					runId: item.target.runId,
					decision: status === "approved" ? "approve" : "reject",
					delegateRecommendation,
				})
			: resolveRuntime.mutateAsync({
					id: item.target.approvalId,
					status,
					reason,
					delegateRecommendation,
				});
	}

	/**
	 * One decision for every request in `row`, in order. It stops at the first
	 * failure so the rest stay waiting rather than half-decided.
	 */
	async function decide(
		row: readonly ApprovalListItem[],
		choice: ApprovalChoice,
		/** Why it was refused, in the person's own words. */
		reason?: string,
	): Promise<ApprovalOutcome | null> {
		if (row.length === 0) return null;
		if (row.length > 1 && row.some((item) => item.actionType === MCP_TOOL_CALL))
			return null;
		const keys = row.map((item) => item.key);
		setPendingKeys((current) => [...current, ...keys]);
		setError(null);
		const status =
			choice === "recommended"
				? (row[0]?.recommendation ?? "rejected")
				: choice;
		let decided = 0;
		// An approved tool call ran inside the decision; its result comes back
		// on the resolved request.
		const executions: (OwnerToolExecutionRecord | null)[] = [];
		try {
			for (const item of row) {
				const settled = await decideOne(item, choice, reason);
				executions.push(
					item.target.plane === "runtime"
						? parseOwnerToolExecution(
								asRecord(asRecord(settled)?.payload)?.execution,
							)
						: null,
				);
				decided += 1;
			}
		} catch (failure) {
			setError(failure);
		} finally {
			setPendingKeys((current) => current.filter((key) => !keys.includes(key)));
		}
		const result =
			decided > 0
				? approvalOutcome(row.slice(0, decided), status, executions)
				: null;
		if (result) setOutcome(result);
		await refresh();
		return result;
	}

	return {
		...reads,
		error,
		outcome,
		dismissOutcome: () => setOutcome(null),
		isPending: (key: string) => pendingKeys.includes(key),
		busy: pendingKeys.length > 0,
		decide,
		/** Re-read every source; the Retry for a decision being recorded. */
		refresh,
		clearExpired,
	};
}
