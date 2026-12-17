import { toJsonRecord } from "@tedix/db/utils/json";
import { transitionKernelRuntimeRunStatus } from "@tedix/db/queries/kernel-run-updates";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import type { BaseContext } from "../../orpc";
import { insertKernelRuntimeEvent } from "./kernel-event-writes";
import { homeRunProgress } from "./runtime-shared";
import type { HomeToolWritePayload } from "./write-executor-owner-tool";

export interface HomeWriteSettleScope {
	payload: HomeToolWritePayload;
	approval: TediApprovalRequest;
	runMetadata: Record<string, unknown>;
	settledAt: string;
	assistantMessageId: string;
	proposalSummary: { appSlug: string; toolName: string; args: unknown };
}

/**
 * Close the parked run without executing. Conditional on requires_approval so
 * terminal runs (canceled mid-flight, already settled) are untouched.
 */
export async function closeWriteRunWithoutExecuting(
	context: BaseContext,
	scope: HomeWriteSettleScope,
	close: {
		preview: string;
		content: string;
		approvalStatus: string;
	},
): Promise<"closed" | "unknown"> {
	const {
		payload,
		approval,
		runMetadata,
		settledAt,
		assistantMessageId,
		proposalSummary,
	} = scope;
	const progress = homeRunProgress({ eventCount: 0, status: "canceled" });
	const preview = close.preview;
	const closed = await transitionKernelRuntimeRunStatus(context.db, {
		id: payload.homeRunId,
		organizationId: payload.organizationId,
		fromStatus: "requires_approval",
		patch: {
			status: "canceled",
			progressValue: progress.current,
			progressLabel: progress.label,
			progressDetail: progress.detail,
			latestEventKind: "run.canceled",
			latestEventAt: settledAt,
			preview,
			completedAt: settledAt,
			updatedAt: settledAt,
			metadata: toJsonRecord({
				...runMetadata,
				approvalStatus: close.approvalStatus,
				approvalResolvedAt: settledAt,
			}),
		},
	});
	if (!closed) return "unknown";
	await insertKernelRuntimeEvent(context, {
		organizationId: payload.organizationId,
		kind: "message.completed",
		conversationId: payload.conversationId,
		runId: payload.homeRunId,
		messageId: assistantMessageId,
		payload: {
			role: "assistant",
			content: close.content,
			channel: "home",
			metadata: {
				homeSubject: true,
				approvalRequestId: approval.id,
				kernelWriteProposal: proposalSummary,
			},
		},
		runtimeMetadata: {
			source: "kernelRuntime.settleHomeToolWriteApproval",
			approvalRequestId: approval.id,
			approvalStatus: close.approvalStatus,
		},
		createdAt: settledAt,
	});
	await insertKernelRuntimeEvent(context, {
		organizationId: payload.organizationId,
		kind: "run.canceled",
		conversationId: payload.conversationId,
		runId: payload.homeRunId,
		messageId: assistantMessageId,
		payload: {
			status: "canceled",
			approvalRequestId: approval.id,
			resolution: approval.resolution ?? null,
			error: null,
		},
		runtimeMetadata: {
			source: "kernelRuntime.settleHomeToolWriteApproval",
			approvalStatus: close.approvalStatus,
		},
		createdAt: settledAt,
	});
	return "closed";
}
