import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../orpc";
import { readChildRunResultAndLiveness } from "./child-run-reads";
import { delegationVerifyCommand } from "./delegation-verification";
import { isWorkstationDispatchedRunRow } from "./delegation-dispatch-staleness";
import { disposeDelegationWorkItem } from "./delegation-disposal";
import type { DelegationAttemptResult } from "./delegation-disposition";
import {
	extractDelegationProofRefs,
	readDelegatedChildSteeringProof,
} from "./delegation-proof";
import {
	surfaceUnblockedDependents,
	type KernelChildEnqueue,
} from "./delegation-enqueue";
import { resolveDelegationWorkItemId } from "./delegation-work-item-link";
import {
	errorMessage,
	isTerminalHomeRunStatus,
	nonNullRecord,
} from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * Release a canceled direct delegation immediately, before child terminal
 * telemetry necessarily arrives. Reused canonical work returns to `accepted`;
 * the run-scoped wrapper is terminal `cancelled`. The exact active attempt is
 * the fence, and attempt settlement closes execution authority atomically.
 */
export async function releaseCanceledDelegationWorkItem(
	context: BaseContext,
	input: {
		createdAt: string;
		row: KernelRuntimeRun;
	},
): Promise<void> {
	if (!input.row.childRunId || !input.row.delegatedTediId) return;
	let workItemId: string | null = null;
	try {
		workItemId = await resolveDelegationWorkItemId(context, input.row);
		if (!workItemId) return;
		const item = await getWorkItemById(context.db, workItemId);
		if (!item || item.orgId !== input.row.organizationId) return;
		const attempt = (
			await listWorkItemAttempts(context.db, {
				orgId: input.row.organizationId,
				workItemId,
			})
		).data.find(
			(candidate) =>
				candidate.runId === input.row.childRunId &&
				["running", "waiting", "retrying"].includes(candidate.runtimeState),
		);
		if (!attempt) return;
		await settleWorkItemAttempt(context.db, {
			orgId: input.row.organizationId,
			workItemId,
			attemptId: attempt.id,
			executor: { type: "tedi", id: input.row.delegatedTediId },
			outcome: "cancelled",
			summary: "Home cancelled delegation",
			settledAt: input.createdAt,
		});
	} catch (error) {
		console.warn(
			"[kernelRuntime] canceled delegation Work Item release failed (fail-soft)",
			{
				workItemId,
				childRunId: input.row.childRunId,
				error: errorMessage(error),
			},
		);
	}
}

export async function disposeTerminalDirectDelegationWorkItem(
	context: BaseContext,
	input: {
		createdAt: string;
		metadata: Record<string, unknown>;
		preview: string | null;
		row: KernelRuntimeRun;
		run: HomeRun;
	},
	deps?: { enqueue?: KernelChildEnqueue },
): Promise<DelegationAttemptResult | null> {
	if (!input.row.delegatedTediId || !input.row.childRunId) return null;
	if (!isTerminalHomeRunStatus(input.run.status)) return null;
	const terminalWorkItemId = await resolveDelegationWorkItemId(
		context,
		input.row,
	);
	if (!terminalWorkItemId) return null;
	const result =
		input.run.status !== "canceled"
			? await readChildRunResultAndLiveness(context, {
					tediId: input.row.delegatedTediId,
					runId: input.row.childRunId,
					organizationId: input.row.organizationId,
					includeMappedWorkstationRun: isWorkstationDispatchedRunRow(input.row),
					verifyCommand: delegationVerifyCommand(input.metadata),
				})
			: {
					transcript: null,
					answer: null,
					liveness: null,
					stopReason: null,
					stop: null,
					declaredOutcome: null,
					readAvailable: true,
				};
	// An unavailable task result is not an ordinary answer without a declaration.
	// Retry reconciliation rather than manufacturing success from runtime termination.
	if (input.run.status === "completed" && result.readAvailable === false) {
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message:
				"Delegated task outcome is unavailable; retry the authoritative child result read",
		});
	}

	const proof = extractDelegationProofRefs({
		metadata: input.metadata,
		transcript: result.transcript,
		liveness: result.liveness,
		stopReason: result.stopReason,
	});
	const steeringProof = await readDelegatedChildSteeringProof(context, {
		delegatedTediId: input.row.delegatedTediId,
		metadata: input.metadata,
		organizationId: input.row.organizationId,
		row: input.row,
	});
	const failure = nonNullRecord(input.metadata.delegationFailure);
	const delegationError =
		optionalString(failure?.error) ??
		optionalString(failure?.reason) ??
		input.preview ??
		null;
	const disposition = await disposeDelegationWorkItem(context, {
		childRunId: input.row.childRunId,
		childRunStatus: input.run.status,
		answer: result.answer,
		childStop: result.stop,
		declaredOutcome: result.declaredOutcome,
		createdAt: input.createdAt,
		delegatedTediId: input.row.delegatedTediId,
		delegationError,
		organizationId: input.row.organizationId,
		proof,
		steeringProof,
		workItemId: terminalWorkItemId,
	});
	await surfaceUnblockedDependents(
		context,
		{
			blockerWorkItemId: terminalWorkItemId,
			organizationId: input.row.organizationId,
			createdAt: input.createdAt,
		},
		deps,
	);
	return disposition;
}
