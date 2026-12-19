import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import type { BaseContext } from "../../orpc";
import { homeRunStatusFromPlanStatus } from "./home-plan";
import { recordHomePlanAssignmentCompletion } from "./run-store-plan-assignment-completion";
import { reconcileHomePlanWithChildStatuses } from "./run-store-plan-assignments";
import { homePlanFinalSynthesisContent } from "./run-store-plan-synthesis";
import {
	errorMessage,
	homeRunProgress,
	isTerminalHomeRunStatus,
	nonNullRecord,
	shouldFailSoftHomeRunSetRead,
} from "./runtime-shared";

export async function reconcileHomePlanRunRowFromChildStatus(
	context: BaseContext,
	input: {
		childRunStatuses: Map<string, Record<string, unknown>>;
		plan: HomePlan;
		row: KernelRuntimeRun;
	},
): Promise<KernelRuntimeRun> {
	const reconciliation = reconcileHomePlanWithChildStatuses(
		input.plan,
		input.childRunStatuses,
	);
	if (!reconciliation.changed) return input.row;
	const reconciledRunStatus = homeRunStatusFromPlanStatus(
		reconciliation.plan.status,
	);
	// A terminal child set is not yet the operator answer. Keep the parent live
	// until the inbox-wake convergence turn has assembled every full child
	// transcript and persisted the single canonical plan-convergence message.
	// This prevents the deterministic evidence table from winning a race against
	// the richer synthesis and then suppressing that better answer in the TUI.
	const awaitingConvergence = isTerminalHomeRunStatus(reconciledRunStatus);
	const runStatus: TediRunStatus = awaitingConvergence
		? "running"
		: reconciledRunStatus;
	const progress = homeRunProgress({
		eventCount: reconciliation.eventCount,
		status: reconciledRunStatus,
	});
	const completedAt = awaitingConvergence ? null : reconciliation.terminalAt;
	const fallbackPreview = awaitingConvergence
		? homePlanFinalSynthesisContent(reconciliation.plan, input.childRunStatuses)
		: null;
	const finalMessageId = input.row.outputMessageId;
	const updatedAt =
		reconciliation.latestEventAt ?? input.row.updatedAt ?? input.row.createdAt;
	const metadata = {
		...nonNullRecord(input.row.metadata),
		homePlan: reconciliation.plan,
		homePlanReconciledAt: updatedAt,
		...(awaitingConvergence ? { homePlanConvergencePending: true } : {}),
		progress,
		source: "kernelRuntime.reconcileHomePlanAssignments",
	};
	const nextRow = {
		...input.row,
		status: runStatus,
		progressValue: progress.current,
		progressLabel: progress.label,
		progressDetail: progress.detail,
		latestEventKind:
			reconciliation.latestEventKind ?? input.row.latestEventKind,
		latestEventAt: reconciliation.latestEventAt ?? input.row.latestEventAt,
		outputMessageId: finalMessageId,
		preview: fallbackPreview ?? reconciliation.preview ?? input.row.preview,
		completedAt,
		updatedAt,
		metadata,
	};
	try {
		// Settle completions before persisting the terminal plan. The next
		// reconcile only sees terminal assignments whose stored status differs,
		// so a plan written first would hide a failed completion forever. Each
		// completion step is replay-safe (live-Attempt-only settlement,
		// insert-if-absent comment and events).
		await Promise.all(
			reconciliation.terminalAssignments.map((assignment) =>
				recordHomePlanAssignmentCompletion(context, {
					assignment,
					conversationId: input.row.conversationId,
					homeRunId: input.row.id,
					organizationId: input.row.organizationId,
				}),
			),
		);
		await updateKernelRuntimeRunForOrg(context.db, {
			id: input.row.id,
			organizationId: input.row.organizationId,
			patch: {
				status: runStatus,
				progressValue: progress.current,
				progressLabel: progress.label,
				progressDetail: progress.detail,
				latestEventKind:
					reconciliation.latestEventKind ?? input.row.latestEventKind,
				latestEventAt: reconciliation.latestEventAt ?? input.row.latestEventAt,
				outputMessageId: finalMessageId,
				preview: fallbackPreview ?? reconciliation.preview ?? input.row.preview,
				completedAt,
				updatedAt,
				metadata,
			},
		});
		return nextRow;
	} catch (error) {
		if (shouldFailSoftHomeRunSetRead(error)) {
			console.warn("[kernelRuntime] plan assignment reconciliation failed", {
				error: errorMessage(error),
				runId: input.row.id,
			});
			return input.row;
		}
		throw error;
	}
}
