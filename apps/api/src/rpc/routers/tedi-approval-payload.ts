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
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import type { TediApprovalRequest as DbApprovalRequest } from "@tedix/db/schema/approvals";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { pilotTediApprovalProposals } from "../../services/organization-interactions";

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
	const rows = await Promise.all(
		uniqueIds.map((id) => getApprovalRequestById(context.db, id)),
	);
	if (rows.some((row) => !row || row.orgId !== organizationId)) {
		throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
	}
	if (options.assertAccess)
		await Promise.all((rows as DbApprovalRequest[]).map(options.assertAccess));
	const approvals = (
		await pilotTediApprovalProposals(
			context.env,
			organizationId,
			rows as DbApprovalRequest[],
		)
	).sort(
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
				? actions.map((action, index) => ({
						...action,
						approval: normalizeApprovalRequest(approvals[index]!, context),
					}))
				: actions,
	};
}
