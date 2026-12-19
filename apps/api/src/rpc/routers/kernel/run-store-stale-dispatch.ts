import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { hasUnacceptedChatDispatch } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import {
	isStaleDelegationDispatchRow,
	isStaleDispatchConfirmed,
	staleDispatchObservedAt,
} from "./delegation-dispatch-staleness";
import { recordHomeDelegationDispatchFailure } from "./run-store-dispatch-failure";
import { buildDelegationFailureEnvelope } from "./delegation-failure-envelope";
import {
	errorMessage,
	homeRunProgress,
	nonNullRecord,
	nowIso,
} from "./runtime-shared";

export async function reconcileStaleDelegationDispatch(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<KernelRuntimeRun> {
	if (!row.delegatedTediId || !row.childRunId) return row;
	if (!isStaleDelegationDispatchRow(row)) return row;
	// First quiet sighting: stamp it and look again later. The child may
	// have accepted the dispatch and simply not published yet.
	if (!isStaleDispatchConfirmed(row)) {
		if (!staleDispatchObservedAt(row)) {
			const metadata = {
				...nonNullRecord(row.metadata),
				staleDispatchObservedAt: nowIso(),
			};
			try {
				await updateKernelRuntimeRunForOrg(context.db, {
					organizationId: row.organizationId,
					id: row.id,
					patch: { metadata: toJsonRecord(metadata) },
				});
				row.metadata = toJsonRecord(metadata);
			} catch (error) {
				console.warn("[kernelRuntime] stale dispatch stamp failed", {
					runId: row.id,
					error: errorMessage(error),
				});
			}
		}
		return row;
	}
	const failedAt = nowIso();
	// An unassigned mapping describes the observed handoff, not a cancellation.
	const dispatchNeverLanded = await didDispatchNeverLand(context, {
		tediId: row.delegatedTediId,
		homeRunId: row.id,
	});
	const error = dispatchNeverLanded
		? "Delegated child dispatch timed out with no assigned child run observed; execution has not been ruled out"
		: "Delegated child dispatch timed out before the child runtime published events";
	const progress = homeRunProgress({
		eventCount: 0,
		status: "failed",
	});
	const preview = `Delegated child dispatch failed: ${error}`;
	const metadata = {
		...nonNullRecord(row.metadata),
		childConversationId: row.childConversationId ?? null,
		childRunId: row.childRunId,
		childRunLatestEventAt: null,
		childRunLatestEventKind: null,
		childRunPreview: null,
		childRunStatus: "unknown",
		delegatedTediId: row.delegatedTediId,
		delegationFailure: buildDelegationFailureEnvelope({
			reason: "dispatch_failed",
			error,
			childStillRunning: true,
		}),
		idempotencyKey: row.id,
		progress,
		source: "kernelRuntime.delegateDispatch",
	};
	try {
		const recorded = await recordHomeDelegationDispatchFailure(context, {
			childConversationId: row.childConversationId,
			childRunId: row.childRunId,
			conversationId: row.conversationId,
			delegatedTediId: row.delegatedTediId,
			error,
			existingMetadata: nonNullRecord(row.metadata),
			failedAt,
			organizationId: row.organizationId,
			runId: row.id,
		});
		if (!recorded) return row;
	} catch (error) {
		console.warn("[kernelRuntime] stale dispatch failure repair failed", {
			runId: row.id,
			error: errorMessage(error),
		});
		return row;
	}
	return {
		...row,
		status: "failed",
		progressValue: progress.current,
		progressLabel: progress.label,
		progressDetail: progress.detail,
		latestEventKind: "run.failed",
		latestEventAt: failedAt,
		preview,
		completedAt: failedAt,
		updatedAt: failedAt,
		metadata: toJsonRecord(metadata),
	};
}

async function didDispatchNeverLand(
	context: BaseContext,
	input: { tediId: string; homeRunId: string },
): Promise<boolean> {
	try {
		return await hasUnacceptedChatDispatch(context.db, input);
	} catch (error) {
		console.warn("[kernelRuntime] didDispatchNeverLand lookup failed", {
			runId: input.homeRunId,
			error: errorMessage(error),
		});
		return false;
	}
}
