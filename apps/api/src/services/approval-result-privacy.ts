import {
	parseOwnerToolExecution,
	isRetryableOwnerToolExecution,
	isRequesterOnlyOwnerToolFailure,
} from "@tedix/api-contract/utils/owner-tool-execution";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { externalSessionHoldsCurrentWorkAttempt } from "@tedix/db/queries/work-items/attempt-liveness";
import type { BaseContext } from "../rpc/orpc";
import { parseOwnerToolCallPayload } from "../rpc/routers/kernel/owner-tool-continuations";
import { parseHomeToolWritePayload } from "../rpc/routers/kernel/write-executor-owner-tool";

type Approval = Pick<
	TediApprovalRequest,
	"orgId" | "tediId" | "actionType" | "payload"
>;
const OUTPUT_KEYS = new Set([
	"executionResult",
	"execution_result",
	"executionError",
	"execution_error",
	"executionSummary",
	"result",
	"output",
	"response",
	"observedResult",
	"observedError",
]);
const EXECUTION_METADATA = new Set([
	"status",
	"startedAt",
	"finishedAt",
	"retryable",
	"attempt",
	"retriedBy",
	// Who has to act and whether a person cleared it: no result content.
	"actionBy",
	"dismissedAt",
	"dismissedBy",
]);
const REDACTED = { redacted: true } as const;
function record(value: unknown): value is Record<string, JsonValue> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Result access is distinct from permission to review or approve a request. */
export function canReadApprovalResult(
	context: BaseContext,
	approval: Approval | null | undefined,
): boolean {
	if (
		!approval ||
		!context.organizationId ||
		context.organizationId !== approval.orgId
	)
		return false;
	const userId = context.authType === "user" ? context.user?.sub : undefined;
	const ownerCall = parseOwnerToolCallPayload(approval.payload);
	if (
		approval.actionType === "mcp.tool_call" ||
		approval.payload.kind === "mcp_tool_call"
	)
		return (
			approval.actionType === "mcp.tool_call" &&
			!!userId &&
			!!ownerCall &&
			userId === ownerCall.initiatedByUserId
		);
	const homeCall = parseHomeToolWritePayload(approval.payload);
	if (
		approval.actionType === "home.tool_write" ||
		approval.payload.kind === "home_tool_write"
	) {
		if (
			approval.actionType !== "home.tool_write" ||
			!homeCall ||
			homeCall.organizationId !== approval.orgId
		)
			return false;
		return homeCall.initiatedByUserId
			? !!userId && userId === homeCall.initiatedByUserId
			: !!homeCall.initiatedByAgentPrincipalId &&
					context.externalAgentPrincipalId ===
						homeCall.initiatedByAgentPrincipalId;
	}
	// A routing tedi on an owner/Home call never establishes result ownership.
	if (context.authType === "tedi" && context.tediId === approval.tediId)
		return true;
	// A current human owner may differ from the original requester after a
	// transfer. Missing original identity grants no access to historical results.
	return false;
}

/**
 * Also lets the agent that asked for an approved call read its result while
 * it holds the current Attempt of the Work it asked for. A runner's next
 * Attempt is a new session of the same principal; without the result it
 * cannot use the approved call and asks for another one.
 */
export async function canReadApprovalResultForWork(
	context: BaseContext,
	approval: Approval | null | undefined,
): Promise<boolean> {
	if (canReadApprovalResult(context, approval)) return true;
	if (
		!approval ||
		approval.actionType !== "mcp.tool_call" ||
		!context.organizationId ||
		context.organizationId !== approval.orgId ||
		!context.externalAgentPrincipalId ||
		!context.externalAgentSessionId
	)
		return false;
	const call = parseOwnerToolCallPayload(approval.payload);
	if (
		!call?.workItemId ||
		call.requestingAgent?.principalId !== context.externalAgentPrincipalId
	)
		return false;
	return externalSessionHoldsCurrentWorkAttempt(context.db, {
		orgId: approval.orgId,
		workItemId: call.workItemId,
		principalId: context.externalAgentPrincipalId,
		sessionId: context.externalAgentSessionId,
	});
}

export function redactApprovalResultPayload(
	payload: Record<string, JsonValue>,
): Record<string, JsonValue> {
	const visible: Record<string, JsonValue> = {};
	for (const [key, value] of Object.entries(payload)) {
		if (OUTPUT_KEYS.has(key)) {
			visible[key] = REDACTED;
			continue;
		}
		if (key !== "execution") {
			visible[key] = value;
			continue;
		}
		if (!record(value)) {
			visible[key] = REDACTED;
			continue;
		}
		const execution: Record<string, JsonValue> = {};
		for (const field of EXECUTION_METADATA)
			if (value[field] !== undefined) execution[field] = value[field]!;
		// Compute the same recovery options before hiding private failure details.
		const run = parseOwnerToolExecution(value);
		if (run?.status === "failed") {
			execution.retryable = isRetryableOwnerToolExecution(run);
			if (isRequesterOnlyOwnerToolFailure(run))
				execution.actionBy = "requester";
		}
		if (value.summary !== undefined)
			execution.summary = "Execution details are available to the requester";
		if (value.error !== undefined)
			execution.error = "Execution details are available to the requester";
		execution.redacted = true;
		visible[key] = execution;
	}
	return visible;
}

/** Apply on reads too: historical stored results may already contain credentials. */
export function approvalPayloadForViewer(
	context: BaseContext,
	approval: Approval,
): Record<string, JsonValue> {
	const payload = approval.payload;
	if (approval.actionType === HOME_MACHINE_WRITE_ACTION)
		return context.authType === "user" &&
			context.organizationId === approval.orgId &&
			context.user?.sub === payload.approverUserId &&
			!context.tediId &&
			!context.ownerHostSessionId &&
			!context.externalAgentPrincipalId &&
			!context.browserAgentSeat
			? payload
			: { kind: "home_machine_write", redacted: true };
	if (
		!Object.keys(payload).some(
			(key) => key === "execution" || OUTPUT_KEYS.has(key),
		)
	)
		return payload;
	return canReadApprovalResult(context, approval)
		? payload
		: redactApprovalResultPayload(payload);
}

/** approvalPayloadForViewer for a single read, where the asking Work's Attempt may read. */
export async function approvalPayloadForWorkViewer(
	context: BaseContext,
	approval: Approval,
): Promise<Record<string, JsonValue>> {
	if (approval.actionType === HOME_MACHINE_WRITE_ACTION)
		return approvalPayloadForViewer(context, approval);
	return (await canReadApprovalResultForWork(context, approval))
		? approval.payload
		: approvalPayloadForViewer(context, approval);
}

export function approvalReceiptForViewer<
	T extends { observedResult: unknown; observedError: unknown },
>(receipt: T, mayReadResult: boolean): T {
	if (mayReadResult) return receipt;
	return {
		...receipt,
		observedResult: receipt.observedResult === null ? null : REDACTED,
		observedError:
			receipt.observedError === null
				? null
				: {
						code: "result_redacted",
						message: "Execution details are available to the requester",
					},
	};
}
