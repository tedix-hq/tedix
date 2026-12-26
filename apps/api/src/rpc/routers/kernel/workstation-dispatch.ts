/**
 * Kernel — certified workstation adapter dispatch.
 *
 * Delivers an APPROVED workstation work order to a workstation-backed tedi and stamps the
 * home run row so reconciliation (`kernelRuntime.readRunSet`) can supervise the
 * child run to completion. This is the missing leg between
 * "approved_waiting_certified_dispatch" (work order parked) and the
 * workstation-backed tedi actually receiving the work.
 *
 * Delivery seam: the SAME in-process cognitive-runtime enqueue the isolate
 * delegation path uses (`defaultKernelDelegateRunner` →
 * `cognitiveRuntime.enqueueMessage`). The minted key makes delivery idempotent;
 * the returned childRunId identifies the Agent runtime ledger. Persist that
 * acknowledged id so Home reads the same run as the runtime's terminal events.
 * Legacy raw-key rows can still resolve through `chat_dispatch_idempotency`.
 *
 * No I/O beyond the injected deps — `enqueue` and `recordDispatchFailure` are
 * provided by kernel-runtime.ts so tests can stub the delivery without a live
 * runtime, and the DB writes go through the caller's drizzle handle.
 */

import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { createError, ErrorCodes } from "../../orpc";
import {
	parseApprovedHomeDelegationResumeScope,
	beginApprovedHomeDelegationResumeDispatch,
	recordApprovedHomeDelegationResumeDispatch,
} from "@tedix/db/queries/kernel-home-delegation-resume-dispatch";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { toJsonRecord } from "@tedix/db/utils/json";
import { renderDelegationWorkOrderMessage } from "./delegation-request";
import {
	mintWorkstationChildRunId,
	workstationDispatchIdentity,
} from "./workstation-dispatch-identity";
import type {
	WorkstationDispatchDeps,
	WorkstationDispatchEnqueue,
	WorkstationDispatchInput,
	WorkstationDispatchResult,
} from "./workstation-dispatch-types";

function stringRecordValue(
	record: Record<string, unknown> | null | undefined,
	key: string,
): string | null {
	const value = record?.[key];
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function resolveWorkItemId(input: WorkstationDispatchInput): string | null {
	const ids = new Set(
		[
			input.workItemId?.trim(),
			stringRecordValue(input.existingMetadata, "workItemId"),
			stringRecordValue(input.existingRuntimeMetadata, "workItemId"),
			stringRecordValue(input.workOrder, "workItemId"),
		].filter((id): id is string => Boolean(id)),
	);
	if (ids.size > 1)
		throw createError(
			ErrorCodes.CONFLICT,
			"Workstation continuation has conflicting Work Item bindings",
		);
	return ids.values().next().value ?? null;
}

function composeWorkstationWorkOrderMessage(input: {
	content: string;
	homeRunId: string;
	workOrder: Record<string, unknown> | null;
}): string {
	return renderDelegationWorkOrderMessage({
		fallbackContent: input.content,
		fallbackWorkOrderId: `work-order:${input.homeRunId}`,
		label: "WORKSTATION",
		workOrder: input.workOrder,
	});
}

/**
 * Deliver an approved workstation work order and stamp the home run row.
 *
 * Success: `kernel_runtime_runs` gets `delegatedTediId` + `childRunId` (so
 * `readChildRunStatusesForRunRows` starts supervising), the work order flips
 * to `status: "dispatched"`, `runtimeMetadata.dispatch` becomes
 * `"workstation-dispatched"` (which also widens the stale-dispatch window for
 * cold workstation paths), and the run STAYS `"queued"` — reconciliation owns
 * all further transitions from runtime terminal events.
 *
 * Failure: the run is marked failed through the same
 * `recordHomeDelegationDispatchFailure` path the isolate dispatch uses
 * (run.failed event + async-completion transcript message + failed row).
 */
export async function dispatchWorkstationWorkOrder(
	deps: WorkstationDispatchDeps,
	input: WorkstationDispatchInput,
): Promise<WorkstationDispatchResult> {
	const now = deps.now ?? (() => new Date().toISOString());
	const childRunId = mintWorkstationChildRunId({
		homeRunId: input.runId,
		tediId: input.targetTediId,
	});
	const content = composeWorkstationWorkOrderMessage({
		content: input.content,
		homeRunId: input.runId,
		workOrder: input.workOrder,
	});
	const workItemId = resolveWorkItemId(input);

	const resumeMarker = input.existingMetadata?.homeDelegationResume;
	const resume = resumeMarker
		? parseApprovedHomeDelegationResumeScope({
				organizationId: input.organizationId,
				runId: input.runId,
				conversationId: input.conversationId,
				metadata: toJsonRecord(input.existingMetadata),
			})
		: null;
	const expectedRuntimeRunId = workstationDispatchIdentity({
		homeRunId: input.runId,
		target: { id: input.targetTediId },
	}).runtimeRunId;
	if (
		resumeMarker &&
		(!resume ||
			resume.targetTediId !== input.targetTediId ||
			resume.expectedChildRunId !== expectedRuntimeRunId ||
			resume.workItemId !== workItemId)
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Recorded approval dispatch scope changed",
		);
	if (
		resume &&
		!(await beginApprovedHomeDelegationResumeDispatch(deps.db, {
			...resume,
			targetTediId: input.targetTediId,
			expectedChildRunId: expectedRuntimeRunId,
			now: now(),
		}))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Recorded approval dispatch was canceled or already started",
		);
	await deps.beforeEnqueue?.();
	let deliveryUnknown = false;
	let enqueueResult: Awaited<ReturnType<WorkstationDispatchEnqueue>>;
	try {
		enqueueResult = await deps.enqueue({
			childRunId,
			content,
			delegateToTediId: input.targetTediId,
			metadata: {
				source: "kernelRuntime.workstationDispatch",
				dispatchMode: "async",
				homeRunId: input.runId,
				homeConversationId: input.conversationId,
				homeMessageId: input.userMessageId,
				delegationWorkOrder: input.workOrder,
				dispatchTrigger: input.trigger,
				...(workItemId ? { workItemId } : {}),
			},
		});
	} catch (error) {
		console.warn("[kernelRuntime.workstationDispatch] enqueue threw", {
			exception: safeExceptionTopology(error),
		});
		deliveryUnknown = true;
		enqueueResult = {
			childRunId,
			error: "Workstation delivery failed",
			status: "failed",
		};
	}

	if (resume) {
		const observedChildRunId = deliveryUnknown
			? null
			: enqueueResult.childRunId;
		const outcome = deliveryUnknown
			? "unknown"
			: enqueueResult.status === "failed"
				? "failed"
				: "acknowledged";
		const recorded = await recordApprovedHomeDelegationResumeDispatch(deps.db, {
			...resume,
			expectedChildRunId: expectedRuntimeRunId,
			observedChildRunId,
			childConversationId: enqueueResult.childConversationId ?? null,
			outcome,
			error: enqueueResult.error,
			now: now(),
		});
		if (!recorded.run)
			throw createError(
				ErrorCodes.CONFLICT,
				"Dispatch result could not be retained; delivery must not be repeated",
			);
		const acknowledged =
			outcome === "acknowledged" && observedChildRunId === expectedRuntimeRunId;
		return {
			childRunId: observedChildRunId ?? expectedRuntimeRunId,
			childConversationId: enqueueResult.childConversationId,
			status: acknowledged ? "dispatched" : "failed",
			...(!acknowledged
				? {
						error:
							enqueueResult.error ??
							"Delivery outcome is unknown; inspect the retained receipt before continuing",
					}
				: {}),
		} as WorkstationDispatchResult;
	}

	if (enqueueResult.status === "failed") {
		const errorText =
			enqueueResult.error ?? "Workstation work order dispatch failed";
		try {
			await deps.recordDispatchFailure({
				childConversationId: enqueueResult.childConversationId ?? null,
				childRunId,
				conversationId: input.conversationId,
				delegatedTediId: input.targetTediId,
				error: errorText,
				existingMetadata: input.existingMetadata ?? null,
				organizationId: input.organizationId,
				runId: input.runId,
			});
		} catch (recordError) {
			console.warn(
				"[kernelRuntime.workstationDispatch] failed-run record failed",
				{ exception: safeExceptionTopology(recordError) },
			);
		}
		return { childRunId, error: errorText, status: "failed" };
	}

	const dispatchedAt = now();
	// The enqueue key identifies delivery; the runtime acknowledgement identifies
	// the ledger run Home must supervise. They differ for the Agent runtime.
	const acknowledgedChildRunId = enqueueResult.childRunId;
	const childConversationId = enqueueResult.childConversationId ?? null;
	const dispatchedWorkOrder = input.workOrder
		? { ...input.workOrder, status: "dispatched" }
		: null;
	const preview =
		"Work order dispatched to the workstation-backed tedi; progress will stream into this work card.";
	const nextMetadata = {
		...input.existingMetadata,
		childConversationId,
		childRunId: acknowledgedChildRunId,
		delegatedTediId: input.targetTediId,
		delegationStatus: "queued",
		delegationWorkOrder: dispatchedWorkOrder,
		...(workItemId ? { workItemId } : {}),
		workstationDispatch: {
			dispatchedAt,
			source: "kernelRuntime.workstationDispatch",
			trigger: input.trigger,
		},
	};
	const nextRuntimeMetadata = {
		...input.existingRuntimeMetadata,
		childRunId: acknowledgedChildRunId,
		dispatch: "workstation-dispatched",
		...(workItemId ? { workItemId } : {}),
	};

	try {
		await updateKernelRuntimeRunForOrg(deps.db, {
			id: input.runId,
			organizationId: input.organizationId,
			patch: {
				// Reconciliation takes over from here — the run stays queued until
				// the workstation-backed child publishes terminal events.
				status: "queued",
				delegatedTediId: input.targetTediId,
				childRunId: acknowledgedChildRunId,
				childConversationId,
				progressValue: 24,
				progressLabel: "Dispatched",
				progressDetail: "Work order delivered to the workstation-backed tedi",
				latestEventKind: "run.started",
				latestEventAt: dispatchedAt,
				preview,
				completedAt: null,
				// Stale-dispatch detection measures from startedAt — anchor it to the
				// DISPATCH moment, not the original enqueue (a human may approve the
				// work order minutes/hours after the run row was created).
				startedAt: dispatchedAt,
				updatedAt: dispatchedAt,
				metadata: nextMetadata,
				runtimeMetadata: nextRuntimeMetadata,
			},
		});
	} catch (error) {
		// The runtime HAS the work order at this point — do not mark the run
		// failed for a bookkeeping write error; reconciliation falls back to the
		// pre-dispatch row (no childRunId) and stale detection will surface it.
		console.warn(
			"[kernelRuntime.workstationDispatch] dispatched-row update failed",
			{ exception: safeExceptionTopology(error) },
		);
	}

	return {
		childConversationId: enqueueResult.childConversationId,
		childRunId: acknowledgedChildRunId,
		status: "dispatched",
	};
}
