import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import type { BaseContext } from "../../orpc";
import { errorMessage } from "./runtime-shared";

/**
 * Keep delegation tracking calm: at most one heartbeat comment per minute,
 * regardless of how many step/tool/delta events the child emits. Exact runtime
 * events remain in the child trace; the Work Item thread only needs a liveness
 * pulse plus structured metadata.
 */
export function delegationWorkItemHeartbeatCommentId(
	workItemId: string,
	referenceAt: string,
): string {
	const referenceMs = Date.parse(referenceAt);
	const bucket = Number.isFinite(referenceMs)
		? new Date(Math.floor(referenceMs / 60_000) * 60_000).toISOString()
		: referenceAt;
	return `${workItemId}:heartbeat:${bucket}`;
}

export function delegationWorkItemHeartbeatBody(input: {
	progress: { current: number; label: string } | null;
}): string {
	const label = input.progress?.label.trim();
	return label
		? `Delegated tedi progress: ${label}.`
		: "Delegated tedi is making progress.";
}

export async function recordDelegationWorkItemHeartbeat(
	context: BaseContext,
	input: {
		childRunId: string;
		createdAt: string;
		delegatedTediId: string;
		latestEventAt: string | null;
		latestEventKind: string | null;
		organizationId: string;
		progress: { current: number; label: string } | null;
		workItemId: string;
	},
): Promise<void> {
	const body = delegationWorkItemHeartbeatBody(input);
	const commentId = delegationWorkItemHeartbeatCommentId(
		input.workItemId,
		input.latestEventAt ?? input.createdAt,
	);
	try {
		await addWorkItemCommentIfAbsent(context.db, {
			id: commentId,
			workItemId: input.workItemId,
			orgId: input.organizationId,
			authorType: "tedi",
			authorId: input.delegatedTediId,
			body,
			metadata: {
				childRunId: input.childRunId,
				childRunLatestEventKind: input.latestEventKind,
				childRunLatestEventAt: input.latestEventAt,
				progress: input.progress,
			},
			createdAt: input.createdAt,
		});
	} catch (error) {
		console.warn("[kernelRuntime] work-item heartbeat insert failed", {
			workItemId: input.workItemId,
			childRunId: input.childRunId,
			error: errorMessage(error),
		});
	}
	// Reporting never renews execution authority. The active runtime owns
	// the exact Attempt heartbeat, including quiet periods without events.
}
