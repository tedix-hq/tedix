import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { inspectWorkstationDispatchAdmission } from "../kernel/workstation-dispatch-admission";
import { workstationDispatchIdentity } from "../kernel/workstation-dispatch-identity";
import { reviewWorkstationDelegationAutonomy } from "./delegation-autonomy-workstation-policy";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	isTerminalHomeRunStatus,
	nonNullRecord,
	nowIso,
} from "../kernel/runtime-shared";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { homeWorkstationAttachPayload } from "../kernel/workstation-attach";
import {
	readKernelUserMessageContent,
	resolveKernelDelegateTarget,
	resolvedWorkstationAttachProgress,
} from "./run-reads-streams";
import { runWorkstationWorkOrderDispatch } from "./workstation-dispatch";
import { optionalString } from "@tedix/worker-kit/text";

export async function resolveKernelWorkstationAttachWorkOrder(
	context: BaseContext,
	input: {
		policyResolution?: boolean;
		approvalRequestId: string;
		organizationId: string;
		resolution?: string | null;
		status: "approved" | "rejected";
	},
): Promise<{
	run: HomeRun;
}> {
	const approval = await getApprovalRequestById(
		context.db,
		input.approvalRequestId,
		input.organizationId,
	);
	if (!approval) {
		throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
	}
	if (approval.status !== input.status) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Home work order approval is "${approval.status}", not "${input.status}"`,
		);
	}
	const payload = homeWorkstationAttachPayload(approval.payload);
	if (!payload) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Approval is not a Home workstation attachment work order",
		);
	}
	const existingRun = await getKernelRuntimeRun(context.db, {
		id: payload.homeRunId,
		organizationId: input.organizationId,
	});
	if (!existingRun) {
		throw createError(ErrorCodes.NOT_FOUND, "Home work order run not found");
	}
	if (
		input.policyResolution &&
		!(await reviewWorkstationDelegationAutonomy(context, existingRun))?.allowed
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Autonomy policy refused the workstation release",
		);
	const resolvedAt = nowIso();
	const progress = resolvedWorkstationAttachProgress(input.status);
	const nextRunStatus: TediRunStatus =
		input.status === "approved" ? "queued" : "canceled";
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};
	const existingWorkItemId = optionalString(existingMetadata.workItemId);
	if (input.status === "approved") {
		if (isTerminalHomeRunStatus(existingRun.status))
			throw createError(
				ErrorCodes.CONFLICT,
				"Terminal Home run cannot dispatch a workstation",
			);
		if (!existingWorkItemId)
			throw createError(
				ErrorCodes.CONFLICT,
				"Approved workstation dispatch has no admitted Work Item",
			);
		const target = await resolveKernelDelegateTarget(context, {
			organizationId: input.organizationId,
			delegateToTediId: payload.delegateToTediId,
		});
		if (!target)
			throw createError(ErrorCodes.NOT_FOUND, "Delegated tedi not found");
		const identity = workstationDispatchIdentity({
			homeRunId: payload.homeRunId,
			target,
		});
		const hasLiveAdmission = await inspectWorkstationDispatchAdmission(
			context,
			{
				organizationId: input.organizationId,
				workItemId: existingWorkItemId,
				targetTediId: target.id,
				runtimeRunId: identity.runtimeRunId,
				now: resolvedAt,
			},
		);
		if (!hasLiveAdmission)
			throw createError(
				ErrorCodes.CONFLICT,
				"Approved workstation dispatch requires a live admitted Work attempt",
			);
	}
	const existingWorkOrder =
		nonNullRecord(existingMetadata.delegationWorkOrder) ??
		payload.workOrder ??
		null;
	const nextWorkOrder = existingWorkOrder
		? {
				...existingWorkOrder,
				status:
					input.status === "approved"
						? "approved_waiting_certified_dispatch"
						: "rejected",
			}
		: null;
	const preview =
		input.status === "approved"
			? input.policyResolution
				? "Autonomy policy released the workstation delegation."
				: "Workstation attachment approved — dispatching the certified work order to the workstation-backed tedi."
			: "Workstation attachment rejected by operator.";
	const nextMetadata = {
		...existingMetadata,
		approvalRequestId: input.approvalRequestId,
		approvalResolvedAt: resolvedAt,
		approvalResolution: input.resolution ?? approval.resolution ?? null,
		approvalStatus: input.status,
		...(input.policyResolution
			? { resolvedBy: { type: "policy", id: "delegation-autonomy.v1" } }
			: {}),
		delegationWorkOrder: nextWorkOrder,
		...(existingWorkItemId
			? {
					workItemId: existingWorkItemId,
				}
			: {}),
		progress,
	};
	await updateKernelRuntimeRunForOrg(context.db, {
		id: payload.homeRunId,
		organizationId: input.organizationId,
		patch: {
			status: nextRunStatus,
			progressValue: progress.current,
			progressLabel: progress.label,
			progressDetail: progress.detail,
			latestEventKind: "approval.resolved",
			latestEventAt: resolvedAt,
			preview,
			completedAt: input.status === "rejected" ? resolvedAt : null,
			updatedAt: resolvedAt,
			metadata: nextMetadata,
		},
	});
	await insertKernelRuntimeEvent(context, {
		id: [
			"home",
			input.organizationId,
			"event",
			"approval.resolved",
			payload.homeConversationId,
			payload.homeRunId,
			input.approvalRequestId,
		].join(":"),
		organizationId: input.organizationId,
		kind: "approval.resolved",
		conversationId: payload.homeConversationId,
		runId: payload.homeRunId,
		delegatedTediId: payload.delegateToTediId,
		payload: {
			approvalRequestId: input.approvalRequestId,
			...(input.policyResolution
				? { resolvedBy: { type: "policy", id: "delegation-autonomy.v1" } }
				: {}),
			delegationWorkOrder: nextWorkOrder,
			nextRunStatus,
			resolution: input.resolution ?? approval.resolution ?? null,
			status: input.status,
		},
		runtimeMetadata: {
			source: "kernelRuntime.resolveDelegationWorkOrder",
			dispatch:
				input.status === "approved"
					? "certified-workstation-attach-initiated"
					: "workstation-attach-rejected",
		},
		createdAt: resolvedAt,
	});
	if (input.status === "rejected" && existingWorkItemId) {
		await cancelWorkItem(context.db, {
			workItemId: existingWorkItemId,
			orgId: input.organizationId,
			actor: { type: "system", id: "home" },
			cancelledAt: resolvedAt,
			reason: "workstation_attach_rejected",
		}).catch((error: unknown) => {
			console.warn({
				component: "kernelRuntime.resolveDelegationWorkOrder",
				event: "workstation_work_item_cancel_failed",
				workItemId: existingWorkItemId,
				exception: safeExceptionTopology(error),
			});
			return null;
		});
	}
	if (input.status === "approved") {
		const sourceContent =
			(await readKernelUserMessageContent(context, {
				conversationId: payload.homeConversationId,
				organizationId: input.organizationId,
				runId: payload.homeRunId,
			})) ??
			optionalString(nonNullRecord(nextWorkOrder)?.requestPreview) ??
			"Complete the approved Home workstation work order.";
		await runWorkstationWorkOrderDispatch(context, {
			content: sourceContent,
			conversationId: payload.homeConversationId,
			delegateToTediId: payload.delegateToTediId,
			existingMetadata: nextMetadata,
			existingRuntimeMetadata: nonNullRecord(existingRun.runtimeMetadata),
			organizationId: input.organizationId,
			runId: payload.homeRunId,
			trigger: input.policyResolution
				? "policy-auto-approval"
				: "human-approval",
			userMessageId: existingRun.inputMessageId ?? `${payload.homeRunId}:input`,
			workItemId: existingWorkItemId,
			workOrder: nextWorkOrder,
		}).catch((error) => {
			console.warn({
				component: "kernelRuntime.resolveDelegationWorkOrder",
				event: "workstation_work_order_dispatch_failed",
				runId: payload.homeRunId,
				exception: safeExceptionTopology(error),
			});
			return null;
		});
	}
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: payload.homeRunId,
		organizationId: input.organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? existingRun),
	};
}

/**
 * Core logic for the proposeCodemodeExecute proc — exported for unit-testing.
 *
 * Arbitrary model JS over the live durable workspace is always HIGH risk, so
 * this ALWAYS parks a human approval card (never auto-resolves via policy). On
 * approval the DO authorizes the whole coding session; the model re-issues
 * `execute`, which then runs inline. The code never leaves the DO — only its
 * SHA-256 hash is recorded here for audit.
 */

/**
 * Core logic for the proposeCodemodeExecute proc — exported for unit-testing.
 *
 * Arbitrary model JS over the live durable workspace is always HIGH risk, so
 * this ALWAYS parks a human approval card (never auto-resolves via policy). On
 * approval the DO authorizes the whole coding session; the model re-issues
 * `execute`, which then runs inline. The code never leaves the DO — only its
 * SHA-256 hash is recorded here for audit.
 */
