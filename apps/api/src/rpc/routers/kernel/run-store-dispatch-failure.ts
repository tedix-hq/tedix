/**
 * Kernel — delegated-dispatch failure recording. Marks a Home delegation run
 * failed and writes its `run.failed` and `message.completed` events. This
 * module must NOT import kernel-runtime.ts (the router imports it; a value
 * import back would create a cycle).
 */

import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { homeNarrationMetadata } from "./home-narration";
import { asyncCompletionAssistantMessageId } from "./kernel-event-rows";
import { insertKernelRuntimeEvent } from "./kernel-event-writes";
import { buildDelegationFailureEnvelope } from "./delegation-failure-envelope";
import { errorMessage, homeRunProgress, nowIso } from "./runtime-shared";
import { homeDelegationCompletionContent } from "./run-store-content";

export async function recordHomeDelegationDispatchFailure(
	context: BaseContext,
	input: {
		childConversationId?: string | null;
		childRunId: string;
		conversationId: string;
		delegatedTediId: string;
		error: string;
		existingMetadata?: Record<string, unknown> | null;
		failedAt?: string;
		organizationId: string;
		/**
		 * Terminal reason for the child run failure. Use `runtime_unavailable` when
		 * the runtime preflight determined the target is unreachable/stopped and
		 * dispatch was never attempted. Defaults to `dispatch_failed`.
		 */
		reason?: "dispatch_failed" | "runtime_unavailable";
		runId: string;
	},
): Promise<boolean> {
	const failedAt = input.failedAt ?? nowIso();
	const reason = input.reason ?? "dispatch_failed";
	// A transport failure does not revoke a dispatch already accepted by the child.
	const childMayExecute = reason === "dispatch_failed";
	const progress = homeRunProgress({
		eventCount: 0,
		status: "failed",
	});
	const preview = `Delegated child dispatch failed: ${input.error}`;
	const nextMetadata = {
		...input.existingMetadata,
		childConversationId: input.childConversationId ?? null,
		childRunId: input.childRunId,
		childRunLatestEventAt: childMayExecute ? null : failedAt,
		childRunLatestEventKind: childMayExecute ? null : "run.failed",
		childRunPreview: childMayExecute ? null : preview,
		childRunStatus: childMayExecute ? "unknown" : "failed",
		delegatedTediId: input.delegatedTediId,
		delegationFailure: buildDelegationFailureEnvelope({
			reason,
			error: input.error,
			childStillRunning: childMayExecute,
		}),
		idempotencyKey: input.runId,
		progress,
		source: "kernelRuntime.delegateDispatch",
	};
	try {
		await updateKernelRuntimeRunForOrg(context.db, {
			id: input.runId,
			organizationId: input.organizationId,
			patch: {
				status: "failed",
				progressValue: progress.current,
				progressLabel: progress.label,
				progressDetail: progress.detail,
				latestEventKind: "run.failed",
				latestEventAt: failedAt,
				preview,
				completedAt: failedAt,
				updatedAt: failedAt,
				metadata: toJsonRecord(nextMetadata),
			},
		});
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.organizationId,
				kind: "run.failed",
				conversationId: input.conversationId,
				runId: input.runId,
				suffix: "delegation-dispatch",
			}),
			organizationId: input.organizationId,
			kind: "run.failed",
			conversationId: input.conversationId,
			runId: input.runId,
			delegatedTediId: input.delegatedTediId,
			childRunId: input.childRunId,
			payload: {
				status: "failed",
				error: input.error,
				reason,
				progress,
			},
			runtimeMetadata: nextMetadata,
			createdAt: failedAt,
		});
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.organizationId,
				kind: "message.completed",
				conversationId: input.conversationId,
				runId: input.runId,
				suffix: "delegation-dispatch-failed",
			}),
			organizationId: input.organizationId,
			kind: "message.completed",
			conversationId: input.conversationId,
			runId: input.runId,
			messageId: asyncCompletionAssistantMessageId(input.runId),
			delegatedTediId: input.delegatedTediId,
			childRunId: input.childRunId,
			payload: {
				role: "assistant",
				content: homeDelegationCompletionContent({
					preview,
					status: "failed",
				}),
				channel: "home",
				metadata: {
					asyncCompletion: true,
					homeSubject: true,
					...nextMetadata,
					// Always status-only: this recorder has no child transcript to
					// relay, so the body is the (status, preview) template and the
					// receipt on this same row renders "Delegated to {tedi} · Failed"
					// plus the exact delegation failure envelope error.
					...homeNarrationMetadata("delegation_status_only"),
				},
			},
			runtimeMetadata: {
				asyncCompletion: true,
				...nextMetadata,
			},
			createdAt: failedAt,
		});
		return true;
	} catch (error) {
		console.warn("[kernelRuntime] delegated dispatch failure write failed", {
			childRunId: input.childRunId,
			error: errorMessage(error),
			runId: input.runId,
		});
		return false;
	}
}
