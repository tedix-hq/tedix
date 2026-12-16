import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { type KernelWriteApprovalDecision } from "@tedix/api-contract/utils/kernel-write-approval";
import {
	admitKernelAutoWrite,
	type CreateApprovalRequestParams,
	resolveApprovalRequest,
} from "@tedix/db/queries/approvals";
import {
	insertAuditEvent,
	type InsertAuditEventParams,
} from "@tedix/db/queries/audit";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import { nowIso } from "./runtime-shared";
import { settleHomeToolWriteApproval } from "./write-approval-settlement";

export interface DirectKernelWriteInput {
	holdAfterSettle?: (work: Promise<void>) => void;
	approval: CreateApprovalRequestParams;
	requestedAudit: InsertAuditEventParams;
	decision: KernelWriteApprovalDecision;
	runId: string;
	conversationId: string;
	metadata: Record<string, unknown>;
}

/** The turn owns execution already. Persist its policy admission and audits
 * before calling the executor; a batch failure must propagate without a write. */
export async function executeDirectKernelWrite(
	context: BaseContext,
	input: DirectKernelWriteInput,
): Promise<{
	executed: boolean;
	finalStatus: TediRunStatus | null;
	assistantEvent: KernelRuntimeEvent | null;
	terminalEvent: KernelRuntimeEvent | null;
}> {
	if (!input.decision.autoResolve)
		throw baseErrorConstructors.FORBIDDEN({
			message: "Direct write was not auto-approved",
		});
	const resolvedAt = nowIso();
	const metadata = {
		...input.metadata,
		approvalStatus: "approved",
		approvalResolvedAt: resolvedAt,
		kernelWriteExecutedAt: resolvedAt,
	};
	const admissionStartedAt = Date.now();
	const admitted = await admitKernelAutoWrite(context.db, {
		approval: input.approval,
		requestedAudit: input.requestedAudit,
		approvedAudit: {
			organizationId: input.approval.orgId,
			actorId: "policy",
			actorType: "service",
			action: "approval.approved",
			resourceType: "approval_request",
			resourceId: input.approval.id,
			metadata: {
				source: "kernelRuntime.autoResolveKernelWrite",
				resolverProvenance: "policy",
				autoResolveSource: input.decision.source,
				autoResolveReason: input.decision.reason.slice(0, 200),
				homeRunId: input.runId,
				conversationId: input.conversationId,
				actionType: input.approval.actionType,
				tediId: input.approval.tediId,
			},
		},
		runId: input.runId,
		metadata: toJsonRecord(metadata),
		resolvedAt,
		resolution: input.decision.reason.slice(0, 200),
	});
	if (!admitted)
		throw baseErrorConstructors.CONFLICT({
			message: "Direct write run is no longer executable",
		});
	let assistantEvent: KernelRuntimeEvent | null = null;
	let terminalEvent: KernelRuntimeEvent | null = null;
	const outcome = await settleHomeToolWriteApproval(
		context,
		{
			approval: {
				...input.approval,
				workflowId: input.approval.workflowId ?? null,
				status: "approved",
				resolvedBy: "policy",
				resolvedAt,
				resolution: input.decision.reason.slice(0, 200),
			},
			status: "approved",
			holdAfterSettle: input.holdAfterSettle,
			onSettledMessage: (event) => {
				assistantEvent = event;
			},
			onSettledTerminal: (event) => {
				terminalEvent = event;
			},
		},
		{ ...metadata, kernelWriteAdmissionMs: Date.now() - admissionStartedAt },
	);
	if (outcome !== "succeeded" && outcome !== "failed")
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message: "Direct write settlement is unknown; execution must not retry",
		});
	return {
		executed: true,
		finalStatus:
			outcome === "succeeded" ? ("completed" as const) : ("failed" as const),
		assistantEvent,
		terminalEvent,
	};
}

/**
 * Auto-resolve a trusted Home tool-write approval through the SAME canonical
 * latch a human approval uses — but attributed to `resolvedBy:'policy'`. Called
 * by `runKernelTurnWork` (via the `autoResolveKernelWrite` dep) ONLY when
 * {@link decideKernelWriteApproval} returned `autoResolve:true`; the gating
 * decision itself is the pure, fail-closed function — this is the execution arm.
 *
 * The audit row is NEVER skipped: the proposal path already created the
 * `tedi_approval_requests` row + `approval.requested` event; this resolves that
 * same row (pending→approved conditional update = the exactly-once latch),
 * records the symmetric `approval.approved` audit event with policy provenance,
 * then executes via `settleHomeToolWriteApproval` (the same settle a human
 * approval drives — run-claim guarded, exactly-once). Fail-soft: a non-pending
 * row (already resolved/cancelled/expired) returns null and the run stays a
 * human gate.
 */
export async function autoResolveKernelWriteApproval(
	context: BaseContext,
	input: {
		approvalRequestId: string;
		organizationId: string;
		runId: string;
		conversationId: string;
		decision: KernelWriteApprovalDecision;
	},
): Promise<{
	executed: boolean;
	finalStatus: TediRunStatus | null;
	assistantEvent: KernelRuntimeEvent | null;
} | null> {
	// Canonical exactly-once latch: pending→approved conditional update. A row
	// that is not pending (human already resolved, cancelled, expired) loses here.
	const resolved = await resolveApprovalRequest(
		context.db,
		input.approvalRequestId,
		{
			status: "approved",
			resolvedBy: "policy",
			resolution: input.decision.reason.slice(0, 200),
		},
	);
	if (!resolved) {
		console.warn(
			"[kernelRuntime] kernel write auto-resolve: approval not pending",
			{ approvalRequestId: input.approvalRequestId },
		);
		return null;
	}
	// Symmetric audit event (mirrors respondApproval's `approval.${status}`),
	// stamped with policy provenance so the trail shows WHO/WHY auto-approved.
	await insertAuditEvent(context.db, {
		organizationId: input.organizationId,
		actorId: "policy",
		actorType: "service",
		action: "approval.approved",
		resourceType: "approval_request",
		resourceId: input.approvalRequestId,
		metadata: {
			source: "kernelRuntime.autoResolveKernelWrite",
			resolverProvenance: "policy",
			autoResolveSource: input.decision.source,
			autoResolveReason: input.decision.reason.slice(0, 200),
			homeRunId: input.runId,
			conversationId: input.conversationId,
			actionType: resolved.actionType,
			tediId: resolved.tediId,
		},
	});
	let assistantEvent: KernelRuntimeEvent | null = null;
	// Execute through the canonical settle hook (run-claim guarded, exactly-once).
	const outcome = await settleHomeToolWriteApproval(context, {
		approval: resolved,
		status: "approved",
		onSettledMessage: (event) => {
			assistantEvent = event;
		},
	});
	// A settled write wrote this status itself; read only when it is unknown.
	const finalStatus: TediRunStatus | null =
		outcome === "succeeded"
			? "completed"
			: outcome === "failed"
				? "failed"
				: (((
						await getKernelRuntimeRun(context.db, {
							id: input.runId,
							organizationId: input.organizationId,
						})
					)?.status as TediRunStatus | undefined) ?? null);
	return { executed: true, assistantEvent, finalStatus };
}
