import type { TediRuntimeEventKind } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import {
	homeRuntimeEventId,
	subagentOutcomeEventKind,
} from "@tedix/api-contract/utils/runtime-events";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import type { BaseContext } from "../../orpc";
import { asyncCompletionAssistantMessageId } from "./kernel-event-rows";
import { insertKernelRuntimeEvent } from "./kernel-event-writes";
import { errorMessage, nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

export type HomeDelegationEventSnapshot = {
	createdAt: string;
	latestEventAt: string | null;
	latestEventKind: TediRuntimeEventKind | undefined;
	preview: string | null;
	row: KernelRuntimeRun;
	run: HomeRun;
};

/** Record active progress on the work card without adding a chat turn. */
export async function recordHomeDelegationProgressMessage(
	context: BaseContext,
	input: HomeDelegationEventSnapshot,
): Promise<void> {
	if (!input.row.delegatedTediId || !input.row.childRunId) return;
	// HomeRun collapses streaming to running; metadata retains the child state.
	if (input.run.status !== "running") return;
	const childRunStatus =
		optionalString(nonNullRecord(input.run.metadata)?.childRunStatus) ??
		input.run.status;
	try {
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.row.organizationId,
				kind: "message.delta",
				conversationId: input.row.conversationId,
				runId: input.row.id,
				childRunId: input.row.childRunId,
				suffix: `progress:${input.latestEventAt ?? input.createdAt}`,
			}),
			organizationId: input.row.organizationId,
			kind: "message.delta",
			conversationId: input.row.conversationId,
			runId: input.row.id,
			delegatedTediId: input.row.delegatedTediId,
			childRunId: input.row.childRunId,
			delta: input.preview ?? undefined,
			payload: {
				role: "assistant",
				channel: "home",
				content: input.preview ?? "",
				metadata: {
					asyncProgress: true,
					childRunId: input.row.childRunId,
					childRunLatestEventAt: input.latestEventAt,
					childRunLatestEventKind: input.latestEventKind ?? null,
					childRunPreview: input.preview,
					childRunStatus,
					delegatedTediId: input.row.delegatedTediId,
					homeRunId: input.row.id,
					homeSubject: true,
					progress: input.run.progress ?? null,
					source: "kernelRuntime.delegationProgress",
				},
			},
			runtimeMetadata: {
				asyncProgress: true,
				childRunId: input.row.childRunId,
				childRunLatestEventAt: input.latestEventAt,
				childRunLatestEventKind: input.latestEventKind ?? null,
				childRunStatus,
				delegatedTediId: input.row.delegatedTediId,
				source: "kernelRuntime.delegationProgress",
			},
			createdAt: input.createdAt,
		});
	} catch (error) {
		console.warn("[kernelRuntime] async progress event insert failed", {
			error: errorMessage(error),
			runId: input.row.id,
			childRunId: input.row.childRunId,
		});
	}
}

/** Shared by the completion writer, recovery gate, and stream repair. */
export function homeDelegationCompletionEventId(row: KernelRuntimeRun): string {
	return homeRuntimeEventId({
		organizationId: row.organizationId,
		kind: "message.completed",
		conversationId: row.conversationId,
		runId: row.id,
		suffix: "delegation-completion",
	});
}

/** Write the outcome before the reply; return whether the reply is durable. */
export async function persistHomeDelegationCompletionEvents(
	context: BaseContext,
	input: HomeDelegationEventSnapshot & {
		childRunId: string;
		delegatedTediId: string;
		content: string;
		messageMetadata: Record<string, unknown>;
	},
): Promise<boolean> {
	const { row, run, childRunId, delegatedTediId } = input;
	const source = "kernelRuntime.delegationCompletion";
	try {
		const outcomeKind =
			input.messageMetadata.handedToRunner === true
				? undefined
				: subagentOutcomeEventKind(run.status);
		if (outcomeKind) {
			await insertKernelRuntimeEvent(context, {
				id: homeRuntimeEventId({
					organizationId: row.organizationId,
					kind: outcomeKind,
					conversationId: row.conversationId,
					runId: row.id,
					childRunId,
				}),
				organizationId: row.organizationId,
				kind: outcomeKind,
				conversationId: row.conversationId,
				runId: row.id,
				delegatedTediId,
				childRunId,
				payload: {
					childRunId,
					childRunLatestEventAt: input.latestEventAt,
					childRunLatestEventKind: input.latestEventKind ?? null,
					childRunPreview: input.preview,
					childRunStatus: run.status,
					delegatedTediId,
					homeRunId: row.id,
					progress: run.progress ?? null,
					source,
				},
				runtimeMetadata: { childRunStatus: run.status, source },
				createdAt: input.createdAt,
			});
		}
		await insertKernelRuntimeEvent(context, {
			id: homeDelegationCompletionEventId(row),
			organizationId: row.organizationId,
			kind: "message.completed",
			conversationId: row.conversationId,
			runId: row.id,
			messageId: asyncCompletionAssistantMessageId(row.id),
			delegatedTediId,
			childRunId,
			payload: {
				role: "assistant",
				content: input.content,
				channel: "home",
				metadata: {
					asyncCompletion: true,
					childRunId,
					childRunLatestEventAt: input.latestEventAt,
					childRunLatestEventKind: input.latestEventKind ?? null,
					childRunPreview: input.preview,
					childRunStatus: run.status,
					delegatedTediId,
					homeRunId: row.id,
					homeSubject: true,
					progress: run.progress ?? null,
					source,
					...input.messageMetadata,
				},
			},
			runtimeMetadata: {
				asyncCompletion: true,
				childRunId,
				childRunLatestEventAt: input.latestEventAt,
				childRunLatestEventKind: input.latestEventKind ?? null,
				childRunStatus: run.status,
				delegatedTediId,
				source,
			},
			createdAt: input.createdAt,
		});
		return true;
	} catch (error) {
		console.warn("[kernelRuntime] async completion message insert failed", {
			error: errorMessage(error),
			runId: row.id,
			childRunId,
		});
		return false;
	}
}

/** Use a separate message ID so the new child can still publish its reply. */
export async function recordHomeDelegationHandoffMessage(
	context: BaseContext,
	input: {
		content: string;
		createdAt: string;
		metadata: Record<string, unknown>;
		previousChildRunId: string | null;
		row: KernelRuntimeRun;
	},
): Promise<void> {
	const suffix = `blocker-recovery:${input.previousChildRunId ?? "none"}`;
	try {
		await insertKernelRuntimeEvent(context, {
			id: homeRuntimeEventId({
				organizationId: input.row.organizationId,
				kind: "message.completed",
				conversationId: input.row.conversationId,
				runId: input.row.id,
				suffix,
			}),
			organizationId: input.row.organizationId,
			kind: "message.completed",
			conversationId: input.row.conversationId,
			runId: input.row.id,
			messageId: `${input.row.id}:${suffix}:assistant`,
			delegatedTediId: input.row.delegatedTediId ?? undefined,
			childRunId: input.previousChildRunId ?? undefined,
			payload: {
				role: "assistant",
				content: input.content,
				channel: "home",
				metadata: {
					asyncCompletion: true,
					childRunId: input.previousChildRunId,
					delegatedTediId: input.row.delegatedTediId,
					homeRunId: input.row.id,
					homeSubject: true,
					source: "kernelRuntime.delegationBlockerRecovery",
					...input.metadata,
				},
			},
			runtimeMetadata: {
				asyncCompletion: true,
				childRunId: input.previousChildRunId,
				delegatedTediId: input.row.delegatedTediId,
				source: "kernelRuntime.delegationBlockerRecovery",
			},
			createdAt: input.createdAt,
		});
	} catch (error) {
		console.warn("[kernelRuntime] blocker hand-off message insert failed", {
			error: errorMessage(error),
			runId: input.row.id,
		});
	}
}
