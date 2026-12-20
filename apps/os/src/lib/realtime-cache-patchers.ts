import type { QueryClient } from "@tanstack/react-query";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import type { RuntimeStreamEvent } from "@tedix/api-contract/schemas/runtime-submissions";
import { pendingApprovalsQueryOptions } from "@/lib/query-options/approvals";
import {
	homeMessagesQueryKey,
	homeRunSetQueryKey,
} from "@/lib/query-options/home";
import type { CachePatchOutcome } from "@/lib/realtime-projections";

type ReadRunSetOutput = { runSet: HomeRunSet };
type ReadMessagesOutput = {
	messages: HomeMessage[];
	nextCursor?: string | null;
};
type ApprovalListOutput = { data: ApprovalRequest[] };

/**
 * Mirror of the server's `isActiveHomeRunStatus`
 * (`apps/api/src/rpc/routers/kernel/runtime-shared.ts`). A POSITIVE whitelist,
 * not the complement: a status added later is inactive on both sides, whereas
 * "everything not terminal is active" would silently disagree with the server
 * the day a new status lands.
 */
const ACTIVE_RUN_STATUSES: ReadonlySet<TediRunStatus> = new Set([
	"queued",
	"running",
	"requires_approval",
]);

// The realtime lane PATCHES this entry with setQueryData by exact key, so it must be
// the very key the Activity surface reads. Contract-derived on both sides is what
// makes that true by construction rather than by two literals agreeing.
export const pendingApprovalsKey = () =>
	pendingApprovalsQueryOptions().queryKey;

export function patchRunSet(
	queryClient: QueryClient,
	conversationId: string,
	runId: string,
	status: TediRunStatus,
	at: string,
	outcome: CachePatchOutcome,
): void {
	const key = homeRunSetQueryKey(conversationId);
	const label = "os-home-run-set";
	const current = queryClient.getQueryData<ReadRunSetOutput>(key);
	const existing = current?.runSet.runs.find((run) => run.id === runId);
	if (current === undefined || existing === undefined) {
		// A run this cache has never seen (the very first turn, or a run started
		// in another tab) cannot be synthesized — the row carries an input
		// message id, runtime ref and timestamps the event does not.
		void queryClient.invalidateQueries({ queryKey: key });
		outcome.invalidated.push(label);
		return;
	}
	if (existing.status === status) return;
	// A terminal run whose cached row still carries an in-flight `progress`
	// label would render "Completed" beside stale progress text, because the
	// event carries no replacement and the timer that used to refetch is gone.
	// The read owns that field; defer to it.
	const terminal =
		status === "completed" || status === "failed" || status === "canceled";
	if (terminal && existing.progress != null) {
		void queryClient.invalidateQueries({ queryKey: key });
		outcome.invalidated.push(label);
		return;
	}
	const runs = current.runSet.runs.map((run) =>
		run.id === runId
			? {
					...run,
					status,
					...(ACTIVE_RUN_STATUSES.has(status) ? {} : { completedAt: at }),
				}
			: run,
	);
	// `activeRunIds` is a pure derivation of the run statuses, so deriving it
	// here cannot drift from the server's own projection.
	const activeRunIds = runs
		.filter((run) => ACTIVE_RUN_STATUSES.has(run.status))
		.map((run) => run.id);
	queryClient.setQueryData<ReadRunSetOutput>(key, {
		...current,
		runSet: { ...current.runSet, runs, activeRunIds, updatedAt: at },
	});
	outcome.patched.push(label);
}

export function patchTranscript(
	queryClient: QueryClient,
	conversationId: string,
	event: RuntimeStreamEvent,
	outcome: CachePatchOutcome,
): void {
	const key = homeMessagesQueryKey(conversationId);
	const label = "os-home-messages";
	const current = queryClient.getQueryData<ReadMessagesOutput>(key);
	const messageId =
		typeof event.messageId === "string" ? event.messageId : null;
	const content =
		typeof event.payload?.content === "string" ? event.payload.content : null;
	const role =
		typeof event.payload?.role === "string" ? event.payload.role : null;
	if (role !== null && role !== "assistant") return;
	// The canonical read is not a passthrough: conversations-reads.ts filters
	// out plan-assignment-completion rows (isHomeMessageEvent) and then runs
	// collapseHomeDelegationNarration, which DROPS or BLANKS rows stamped
	// homeNarration — measured at ~40% of a live thread. Appending those
	// verbatim renders bubbles the read would never return, and with the live
	// lane on there is no longer a poll to correct them. Rather than mirror two
	// server-side dispositions here (where they would silently drift), defer to
	// the read whenever either marker is present.
	const metadata = event.payload?.metadata;
	if (metadata && typeof metadata === "object") {
		const marked = metadata as {
			homeNarration?: unknown;
			source?: unknown;
		};
		if (
			marked.homeNarration !== undefined ||
			marked.source === "kernelRuntime.planAssignmentCompletion"
		) {
			void queryClient.invalidateQueries({ queryKey: key });
			outcome.invalidated.push(label);
			return;
		}
	}
	if (current === undefined || messageId === null || content === null) {
		// Nothing to merge into, or the event did not carry the answer: the read
		// is the only source of the durable row.
		void queryClient.invalidateQueries({ queryKey: key });
		outcome.invalidated.push(label);
		return;
	}
	const index = current.messages.findIndex(
		(message) => message.id === messageId,
	);
	if (index >= 0 && current.messages[index]?.content === content) return;
	// Identity is READ off the cached page, never invented: an id-keyed merge
	// with the wrong organizationId would render, then flip on the next fetch.
	const anchor = current.messages[0];
	if (anchor === undefined) {
		void queryClient.invalidateQueries({ queryKey: key });
		outcome.invalidated.push(label);
		return;
	}
	const merged: HomeMessage = {
		...(index >= 0 ? current.messages[index] : undefined),
		id: messageId,
		organizationId: anchor.organizationId,
		conversationId: anchor.conversationId,
		...(typeof event.runId === "string" ? { runId: event.runId } : {}),
		role: "assistant",
		status: "completed",
		content,
		createdAt: event.createdAt,
		completedAt: event.createdAt,
	};
	const messages =
		index >= 0
			? current.messages.map((message, at) => (at === index ? merged : message))
			: [...current.messages, merged];
	queryClient.setQueryData<ReadMessagesOutput>(key, { ...current, messages });
	outcome.patched.push(label);
}

export function patchPendingApprovals(
	queryClient: QueryClient,
	approvalRequestId: string,
	outcome: CachePatchOutcome,
): void {
	const key = pendingApprovalsKey();
	const label = "os-approvals/pending";
	const current = queryClient.getQueryData<ApprovalListOutput>(key);
	if (current === undefined) return;
	const data = current.data.filter((row) => row.id !== approvalRequestId);
	if (data.length === current.data.length) return;
	queryClient.setQueryData<ApprovalListOutput>(key, { ...current, data });
	outcome.patched.push(label);
}
