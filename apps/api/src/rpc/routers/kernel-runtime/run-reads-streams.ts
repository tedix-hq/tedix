import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { ApprovalRequestIdSchema } from "@tedix/api-contract/schemas/approval-request-id";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import type { Tedi } from "@tedix/db/schema/tedis";
import {
	deterministicUuidFromKeyedDigest,
	errorMessage,
	nonNullRecord,
} from "../kernel/runtime-shared";
import { getOrganizationTedi } from "@tedix/db/queries/kernel-runtime-support";
import { resolveRuntimeApprovalTimeout } from "@tedix/api-contract/utils/runtime-approval-authority";
import { optionalString } from "@tedix/worker-kit/text";

export async function resolveKernelDelegateTarget(
	context: BaseContext,
	input: {
		delegateToTediId: string;
		organizationId: string;
	},
): Promise<Tedi | null> {
	const target = await getOrganizationTedi(context.db, {
		id: input.delegateToTediId,
		organizationId: input.organizationId,
	});
	if (!target) {
		throw createError(ErrorCodes.NOT_FOUND, "Delegated tedi not found");
	}
	if (target.status === "paused") {
		throw createError(
			ErrorCodes.CONFLICT,
			"This tedi is paused. Resume it in Team before sending another task or message.",
		);
	}
	return target;
}

/**
 * The Home-bound approval id mirrors the run id so `respondApproval` can reach
 * it through `runMetadata.approvalRequestId` and one re-enqueue reuses the
 * pending row. A Home run id is a caller-chosen idempotency key, though, and
 * `ApprovalRequestIdSchema` (uuid | `tool-review-<64hex>`) narrows what the
 * typed approval surfaces accept — a non-UUID run id would mint an approval
 * `tediApprovals.getById/resolve/cancel` can never address. Fall back to a
 * deterministic digest UUID (same shape as `homeToolWriteApprovalRequestId`)
 * so any emitted approval stays openable; `payload.homeRunId` keeps the link
 * back to the run.
 */
export async function delegationWorkOrderApprovalRequestId(
	runId: string,
): Promise<string> {
	if (ApprovalRequestIdSchema.safeParse(runId).success) return runId;
	return deterministicUuidFromKeyedDigest("workstation-attach", runId);
}

export function assertKernelApprovalStillPending(input: {
	expiresAt: string;
	status: string;
}): void {
	const timeout = resolveRuntimeApprovalTimeout(input);
	if (!timeout.expired) return;
	throw createError(
		ErrorCodes.CONFLICT,
		`This approval request has expired; timeout policy defaulted to deny (${timeout.reason})`,
	);
}

/**
 * Recover the verbatim operator request for a Home run from its persisted
 * `message.received` ledger event. Used by the human-approval workstation
 * dispatch trigger — the approval payload only carries a truncated
 * requestPreview, but the work order's source content should be the full ask.
 */
export async function readKernelUserMessageContent(
	context: BaseContext,
	input: {
		conversationId: string;
		organizationId: string;
		runId: string;
	},
): Promise<string | null> {
	try {
		const rows = await listKernelRuntimeEvents(context.db, {
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			runId: input.runId,
			kind: "message.received",
			limit: 1,
		});
		return optionalString(nonNullRecord(rows[0]?.payload)?.content) ?? null;
	} catch (error) {
		console.warn("[kernelRuntime] user message content read failed", {
			error: errorMessage(error),
			runId: input.runId,
		});
		return null;
	}
}

export function resolvedWorkstationAttachProgress(
	status: "approved" | "rejected",
): {
	current: number;
	detail: string;
	label: string;
	total: number;
} {
	return status === "approved"
		? {
				current: 76,
				detail: "Certified workstation adapter dispatch pending",
				label: "Approved",
				total: 100,
			}
		: {
				current: 100,
				detail: "Workstation attachment declined",
				label: "Rejected",
				total: 100,
			};
}

/**
 * Wire {@link runKernelTurnWork}'s injected dependencies from a context. Used by
 * BOTH execution contexts: inline in `enqueueMessage` (request context) and
 * inside `KernelDO` (synthetic context built via `createContext`).
 *
 * `kernel` / `writeProposalPlanner` read the module-level test seams
 * (`activeKernel` / `activeKernelWriteProposalPlanner`) at CALL time — not at
 * deps-build time — so `kernelRuntimeTestHooks` stubbing keeps working wherever
 * the turn body runs.
 */
