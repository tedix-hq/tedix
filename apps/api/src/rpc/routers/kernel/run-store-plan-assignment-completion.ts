import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { surfaceUnblockedDependents } from "./delegation-enqueue";
import { insertKernelRuntimeEvent } from "./kernel-event-writes";
import type { ReconciledHomePlanAssignment } from "./run-store-plan-assignments";
import { kernelUnblockEnqueue } from "./run-store-unblock-enqueue";
import { nowIso } from "./runtime-shared";

function homePlanAssignmentCompletionContent(input: {
	assignment: HomePlan["assignments"][number];
	preview: string | null;
	status: HomePlan["assignments"][number]["status"];
}): string {
	const evidence = input.preview ? ` Latest evidence: ${input.preview}` : "";
	switch (input.status) {
		case "completed":
			return `${input.assignment.ownerLabel} finished the approved Home assignment.${evidence}`;
		case "failed":
			return `${input.assignment.ownerLabel} reported that the approved Home assignment failed.${evidence}`;
		case "canceled":
			return `${input.assignment.ownerLabel}'s approved Home assignment was canceled.${evidence}`;
		default:
			return `${input.assignment.ownerLabel} published an update for the approved Home assignment.${evidence}`;
	}
}

async function insertWorkItemCommentIfAbsent(
	context: BaseContext,
	input: {
		authorId: string;
		body: string;
		createdAt: string;
		id: string;
		metadata: Record<string, unknown>;
		orgId: string;
		workItemId: string;
	},
): Promise<void> {
	await addWorkItemCommentIfAbsent(context.db, {
		id: input.id,
		workItemId: input.workItemId,
		orgId: input.orgId,
		authorType: "system",
		authorId: input.authorId,
		body: input.body,
		metadata: toJsonRecord(input.metadata),
		createdAt: input.createdAt,
	});
}

export async function recordHomePlanAssignmentCompletion(
	context: BaseContext,
	input: {
		assignment: ReconciledHomePlanAssignment;
		conversationId: string;
		homeRunId: string;
		organizationId: string;
	},
): Promise<void> {
	const assignment = input.assignment.assignment;
	if (!assignment.childRunId) return;
	const createdAt =
		input.assignment.terminalAt ?? input.assignment.latestEventAt ?? nowIso();
	const content = homePlanAssignmentCompletionContent({
		assignment,
		preview: input.assignment.preview,
		status: input.assignment.status,
	});
	if (assignment.workItemId) {
		const completionMetadata = {
			childRunId: assignment.childRunId,
			childRunLatestEventAt: input.assignment.latestEventAt,
			childRunLatestEventKind: input.assignment.latestEventKind ?? null,
			childRunPreview: input.assignment.preview,
			childRunStatus: input.assignment.status,
			homePlanAssignmentId: assignment.id,
			homeRunId: input.homeRunId,
			source: "kernelRuntime.planAssignmentCompletion",
		};
		const attempt = (
			await listWorkItemAttempts(context.db, {
				orgId: input.organizationId,
				workItemId: assignment.workItemId,
			})
		).data.find(
			(candidate) =>
				candidate.runId === assignment.childRunId &&
				["running", "waiting", "retrying"].includes(candidate.runtimeState),
		);
		if (attempt) {
			await settleWorkItemAttempt(context.db, {
				orgId: input.organizationId,
				workItemId: assignment.workItemId,
				attemptId: attempt.id,
				executor: { type: "tedi", id: assignment.ownerTediId },
				outcome:
					input.assignment.status === "completed"
						? "succeeded"
						: input.assignment.status === "canceled"
							? "cancelled"
							: "failed",
				summary: content,
				metadata: toJsonRecord(completionMetadata),
				settledAt: createdAt,
			});
		}
		await insertWorkItemCommentIfAbsent(context, {
			id: `${assignment.workItemId}:home-plan-terminal:${input.assignment.status}:${assignment.childRunId}`,
			workItemId: assignment.workItemId,
			orgId: input.organizationId,
			authorId: "home",
			body: content,
			metadata: {
				assignmentId: assignment.id,
				childRunId: assignment.childRunId,
				childRunLatestEventAt: input.assignment.latestEventAt,
				childRunLatestEventKind: input.assignment.latestEventKind ?? null,
				childRunPreview: input.assignment.preview,
				childRunStatus: input.assignment.status,
				homeRunId: input.homeRunId,
			},
			createdAt,
		});
		// A terminal plan branch clears a blocker edge: run the unblock watcher so
		// a sibling assignment whose dispatch was deferred on this branch actually
		// dispatches (the cross-assignment deadlock fix — previously nothing fired
		// here and a deferred sibling waited forever; live repro run 234803c5).
		if (
			input.assignment.status === "completed" ||
			input.assignment.status === "canceled"
		) {
			await surfaceUnblockedDependents(
				context,
				{
					blockerWorkItemId: assignment.workItemId,
					organizationId: input.organizationId,
					createdAt,
				},
				{ enqueue: kernelUnblockEnqueue(context) },
			);
		}
	}
	const outcomeKind =
		input.assignment.status === "completed"
			? "subagent.completed"
			: input.assignment.status === "failed" ||
				  input.assignment.status === "canceled"
				? "subagent.failed"
				: null;
	if (outcomeKind) {
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.organizationId,
				kind: outcomeKind,
				conversationId: input.conversationId,
				runId: input.homeRunId,
				suffix: assignment.id,
			}),
			organizationId: input.organizationId,
			kind: outcomeKind,
			conversationId: input.conversationId,
			runId: input.homeRunId,
			delegatedTediId: assignment.ownerTediId,
			childRunId: assignment.childRunId,
			payload: {
				childRunId: assignment.childRunId,
				childRunLatestEventAt: input.assignment.latestEventAt,
				childRunLatestEventKind: input.assignment.latestEventKind ?? null,
				childRunPreview: input.assignment.preview,
				childRunStatus: input.assignment.status,
				delegatedTediId: assignment.ownerTediId,
				homePlanAssignmentId: assignment.id,
				homeRunId: input.homeRunId,
				source: "kernelRuntime.planAssignmentCompletion",
				workItemId: assignment.workItemId ?? null,
			},
			runtimeMetadata: {
				childRunStatus: input.assignment.status,
				source: "kernelRuntime.planAssignmentCompletion",
			},
			createdAt,
		});
	}
	await insertKernelRuntimeEvent(context, {
		id: homeRuntimeEventId({
			organizationId: input.organizationId,
			kind: "message.completed",
			conversationId: input.conversationId,
			runId: input.homeRunId,
			suffix: `${assignment.id}:plan-assignment-completion`,
		}),
		organizationId: input.organizationId,
		kind: "message.completed",
		conversationId: input.conversationId,
		runId: input.homeRunId,
		// Per-assignment id family — intentionally NOT
		// asyncCompletionAssistantMessageId(), which is the run-level message id
		// that the terminal reconcile outputMessageId points at.
		messageId: `${input.homeRunId}:${assignment.id}:async-completion:assistant`,
		delegatedTediId: assignment.ownerTediId,
		childRunId: assignment.childRunId,
		payload: {
			role: "assistant",
			content,
			channel: "home",
			metadata: {
				asyncCompletion: true,
				childRunId: assignment.childRunId,
				childRunLatestEventAt: input.assignment.latestEventAt,
				childRunLatestEventKind: input.assignment.latestEventKind ?? null,
				childRunPreview: input.assignment.preview,
				childRunStatus: input.assignment.status,
				delegatedTediId: assignment.ownerTediId,
				homePlanAssignmentId: assignment.id,
				homeRunId: input.homeRunId,
				homeSubject: true,
				source: "kernelRuntime.planAssignmentCompletion",
				workItemId: assignment.workItemId ?? null,
			},
		},
		runtimeMetadata: {
			asyncCompletion: true,
			childRunId: assignment.childRunId,
			childRunLatestEventAt: input.assignment.latestEventAt,
			childRunLatestEventKind: input.assignment.latestEventKind ?? null,
			childRunStatus: input.assignment.status,
			delegatedTediId: assignment.ownerTediId,
			homePlanAssignmentId: assignment.id,
			source: "kernelRuntime.planAssignmentCompletion",
			workItemId: assignment.workItemId ?? null,
		},
		createdAt,
	});
}
