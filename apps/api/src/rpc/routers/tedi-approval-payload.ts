import { matchingApprovalWork } from "./owner-tool-call-identity";
import { parseOwnerToolCallPayload } from "./kernel/owner-tool-continuations";
import { hasVerifiedRequesterGrant } from "./kernel/owner-tool-run";
import { approvalRequester } from "../../services/approval-withdrawal";
import { approvalPayloadForViewer } from "../../services/approval-result-privacy";
import {
	type ApprovalReviewManifest,
	type ApprovalRequest,
} from "@tedix/api-contract/contracts/tedi-approvals";
import { listApprovalExecutionReceipts } from "@tedix/db/queries/approval-simulations";
import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import {
	resolveRuntimeApprovalTimeout,
	runtimeApprovalReviewSemantics,
} from "@tedix/api-contract/utils/runtime-approval-authority";
import { getApprovalRequestsByIds } from "@tedix/db/queries/approval-reads";
import type { TediApprovalRequest as DbApprovalRequest } from "@tedix/db/schema/approvals";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export function parseApprovalPayload(
	value: unknown,
): Record<string, JsonValue> {
	const parsed = JsonValueSchema.safeParse(value);
	if (
		!parsed.success ||
		parsed.data === null ||
		typeof parsed.data !== "object" ||
		Array.isArray(parsed.data)
	) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Stored approval payload is not valid JSON object data",
		);
	}
	return parsed.data;
}

export function normalizeApprovalRequest(
	row: DbApprovalRequest,
	context: BaseContext,
): ApprovalRequest {
	return normalizeCanonicalApprovalRequest(
		row,
		approvalPayloadForViewer(context, {
			...row,
			payload: parseApprovalPayload(row.payload),
		}),
	);
}

export function normalizeCanonicalApprovalRequest(
	row: DbApprovalRequest,
	payload = parseApprovalPayload(row.payload),
): ApprovalRequest {
	const status =
		resolveRuntimeApprovalTimeout(row).terminalStatus ?? row.status;
	return {
		id: row.id,
		tediId: row.tediId,
		orgId: row.orgId,
		actionType: row.actionType,
		description: row.description,
		payload,
		status,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		resolvedAt: row.resolvedAt,
		resolvedBy: row.resolvedBy,
		resolution: row.resolution,
		workflowId: row.workflowId,
		review: runtimeApprovalReviewSemantics({
			id: row.id,
			tediId: row.tediId,
			actionType: row.actionType,
			description: row.description,
			payload,
			status,
			expiresAt: row.expiresAt,
			workflowId: row.workflowId,
		}),
	};
}

export async function approvalInputHash(
	row: DbApprovalRequest,
): Promise<string> {
	return `sha256:${await canonicalDigest({
		id: row.id,
		tediId: row.tediId,
		orgId: row.orgId,
		actionType: row.actionType,
		description: row.description,
		payload: row.payload,
		createdAt: row.createdAt,
		expiresAt: row.expiresAt,
		workflowId: row.workflowId,
	})}`;
}

export async function buildApprovalReviewManifest(
	context: BaseContext,
	organizationId: string,
	approvalRequestIds: string[],
	options: {
		projectForViewer?: boolean;
		assertAccess?: (request: DbApprovalRequest) => Promise<void>;
	} = {},
): Promise<ApprovalReviewManifest> {
	const uniqueIds = [...new Set(approvalRequestIds)];
	if (uniqueIds.length !== approvalRequestIds.length)
		throw createError(ErrorCodes.BAD_REQUEST, "Approval ids must be unique");
	const rows = await getApprovalRequestsByIds(context.db, {
		orgId: organizationId,
		ids: uniqueIds,
	});
	if (rows.length !== uniqueIds.length) {
		throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
	}
	if (options.assertAccess) await Promise.all(rows.map(options.assertAccess));
	const approvals = rows.sort(
		(left, right) =>
			left.createdAt.localeCompare(right.createdAt) ||
			left.id.localeCompare(right.id),
	);
	const actions = await Promise.all(
		approvals.map(async (approval, order) => {
			const receipts = await listApprovalExecutionReceipts(context.db, {
				organizationId,
				approvalRequestId: approval.id,
			});
			const executableInputHash =
				approval.payload.kind === "home_tool_write"
					? `sha256:${await canonicalDigest(approval.payload)}`
					: null;
			const receipt = executableInputHash
				? receipts.findLast(
						(candidate) => candidate.canonicalInputHash === executableInputHash,
					)
				: receipts.at(-1);
			const executionState = receipt
				? receipt.outcome === "succeeded"
					? "succeeded"
					: "failed"
				: approval.status === "approved"
					? "unknown"
					: "none";
			return {
				order,
				inclusion: "requested" as const,
				canonicalInputHash: await approvalInputHash(approval),
				approval: normalizeCanonicalApprovalRequest(approval),
				execution: {
					state: executionState as "none" | "succeeded" | "failed" | "unknown",
					receiptId: receipt?.id ?? null,
				},
			};
		}),
	);
	const snapshot = { actions };
	return {
		manifestHash: `sha256:${await canonicalDigest(snapshot)}`,
		generatedAt: new Date().toISOString(),
		actions:
			options.projectForViewer !== false
				? await Promise.all(
						actions.map(async (action, index) => ({
							...action,
							approval: await reviewableApproval(approvals[index]!, context),
						})),
					)
				: actions,
	};
}

export async function approvalBlocker(
	row: DbApprovalRequest,
	context: BaseContext,
) {
	if (row.status !== "pending") return;
	const call = parseOwnerToolCallPayload(row.payload);
	if (!call) return;
	if (
		call.requestingAgent &&
		!(await matchingApprovalWork(context, row.orgId, row.payload))
	)
		return "The Work changed after this request. Reject it and ask the agent to submit a new request for the current Work.";
	if (call.target.transport !== "mcp") return;
	const decidedForAgent = call.requestingAgent || call.requestingTedi;
	const actor = decidedForAgent ? context.user?.sub : call.initiatedByUserId;
	if (!actor || !hasVerifiedRequesterGrant(context, call, actor, row.orgId))
		return decidedForAgent
			? "This session cannot use the connection. Open this request in Tedix OS as an owner with connection access."
			: "The person who requested this action must approve it in Tedix OS with access to the connection.";
}

export async function reviewableApproval(
	row: DbApprovalRequest,
	context: BaseContext,
	request = normalizeApprovalRequest(row, context),
) {
	if (request.status !== "pending") return request;
	const [blocker, requester] = await Promise.all([
		approvalBlocker(row, context),
		approvalRequester(context, row),
	]);
	return {
		...request,
		...(blocker ? { approvalBlocker: blocker } : {}),
		...(requester ? { canWithdraw: true as const } : {}),
	};
}

export async function assertApprovalCanRun(
	row: DbApprovalRequest,
	context: BaseContext,
) {
	const blocker = await approvalBlocker(row, context);
	if (blocker) throw createError(ErrorCodes.CONFLICT, blocker);
}
