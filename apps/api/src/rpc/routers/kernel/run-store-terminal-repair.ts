import {
	type TediRunStatus,
	TediRuntimeEventKindSchema,
} from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	transitionKernelRuntimeRunStatus,
	updateKernelRuntimeRunForOrg,
} from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	kernelRunStatusToSubmissionOutcome,
	settleKernelSubmission,
} from "../../../kernel/runtime-submission-bridge";
import type { BaseContext } from "../../orpc";
import { disposeTerminalDirectDelegationWorkItem } from "./delegation-terminal";
import { DelegationWorkItemReadError } from "./delegation-work-item-link";
import { asyncCompletionAssistantMessageId } from "./kernel-event-rows";
import { recordHomeDelegationCompletionMessage } from "./run-store-completion";
import { homeDelegationCompletionEventId } from "./run-store-delegation-events";
import { normalizeHomeRunRecord } from "./run-store-normalization";
import { kernelUnblockEnqueue } from "./run-store-unblock-enqueue";
import { errorMessage, nonNullRecord } from "./runtime-shared";

export async function repairTerminalHomeRunCompletion(
	context: BaseContext,
	row: KernelRuntimeRun,
	childRunStatuses: Map<string, Record<string, unknown>>,
	unreadWorkItemChildRunIds?: Set<string>,
): Promise<void> {
	const outputMessageId = asyncCompletionAssistantMessageId(row.id);
	if (row.outputMessageId !== outputMessageId) {
		try {
			await updateKernelRuntimeRunForOrg(context.db, {
				organizationId: row.organizationId,
				id: row.id,
				patch: { outputMessageId },
			});
			row.outputMessageId = outputMessageId;
		} catch (error) {
			console.warn("[kernelRuntime] output-message stamp failed", {
				runId: row.id,
				error: errorMessage(error),
			});
			return;
		}
	}
	const run = normalizeHomeRunRecord(row, childRunStatuses);
	const runMetadata = nonNullRecord(run.metadata) ?? {};
	const latestEventKindParse = row.latestEventKind
		? TediRuntimeEventKindSchema.safeParse(row.latestEventKind)
		: null;
	const createdAt =
		run.completedAt ?? run.updatedAt ?? row.updatedAt ?? row.createdAt;
	let completionMessageExists = false;
	try {
		const [existingCompletion] = await listKernelRuntimeEvents(context.db, {
			id: homeDelegationCompletionEventId(row),
			organizationId: row.organizationId,
			limit: 1,
		});
		completionMessageExists = Boolean(existingCompletion);
	} catch (error) {
		// Fall back to the idempotent insert if the existence check fails.
		console.warn("[kernelRuntime] completion-message existence check failed", {
			error: errorMessage(error),
			runId: row.id,
		});
	}
	try {
		// Dispose first so a repaired completion message can include the proof verdict.
		const disposition = await disposeTerminalDirectDelegationWorkItem(
			context,
			{
				createdAt,
				metadata: runMetadata,
				preview:
					typeof runMetadata.childRunPreview === "string"
						? runMetadata.childRunPreview
						: (row.preview ?? null),
				row,
				run,
			},
			{ enqueue: kernelUnblockEnqueue(context) },
		);
		if (!completionMessageExists) {
			await recordHomeDelegationCompletionMessage(context, {
				createdAt,
				disposition,
				latestEventAt: row.latestEventAt ?? null,
				latestEventKind:
					latestEventKindParse?.success === true
						? latestEventKindParse.data
						: undefined,
				preview: row.preview ?? null,
				row,
				run,
			});
		}
		// Settlement closes open run streams, so record the reply first.
		await settleTerminalHomeRunSubmission(
			context,
			row,
			disposition?.handedToRunner ? "completed" : run.status,
		);
		const metadata = toJsonRecord({
			...runMetadata,
			delegationDisposedChildRunId: row.childRunId,
			...(disposition?.handedToRunner ? { handedToRunner: true } : {}),
		});
		const stamped = await transitionKernelRuntimeRunStatus(context.db, {
			organizationId: row.organizationId,
			id: row.id,
			fromStatus: row.status,
			expectedUpdatedAt: row.updatedAt,
			patch: { metadata },
		});
		if (stamped) row.metadata = metadata;
	} catch (error) {
		if (error instanceof DelegationWorkItemReadError && row.childRunId)
			unreadWorkItemChildRunIds?.add(row.childRunId);
		// A failed historical repair must not erase the rest of the run set.
		console.warn("[kernelRuntime] terminal completion repair failed", {
			error: errorMessage(error),
			runId: row.id,
		});
	}
}

export async function settleTerminalHomeRunSubmission(
	context: BaseContext,
	row: KernelRuntimeRun,
	status: TediRunStatus,
): Promise<void> {
	const outcome = kernelRunStatusToSubmissionOutcome(status);
	if (!outcome) return;
	await settleKernelSubmission(context.db, {
		runId: row.id,
		organizationId: row.organizationId,
		conversationId: row.conversationId,
		outcome,
	});
}
