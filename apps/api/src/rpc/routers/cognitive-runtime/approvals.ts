import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { listTediApprovalRequests } from "@tedix/db/queries/cognitive-runtime";
import {
	resolveRuntimeApprovalTimeout,
	runtimeApprovalAuditAction,
	runtimeApprovalResolutionStatus,
	runtimeApprovalResolvedPayload,
} from "@tedix/api-contract/utils/runtime-approval-authority";
import { parseCodemodeExecuteWritePayload } from "@tedix/api-contract/schemas/codemode-execute-write";
import { toJsonRecord } from "@tedix/db/utils/json";
import { authed, insertRuntimeEvent, requireTediAccess } from "./events-policy";
import {
	decodeRuntimeListCursor,
	nextRuntimeEventCursor,
} from "./runtime-event-cursors";
import {
	approvalAuditActor,
	nonNullRecord,
	normalizeApprovalRequest,
} from "./runtime-event-normalize";

export const listApprovalsRoute = authed.listApprovals
	.use(AUTHZ.tedisRead)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const limit = input.limit ?? 100;
		const status =
			input.status === "canceled" ? "cancelled" : (input.status ?? "pending");
		const rows = await listTediApprovalRequests(context.db, {
			tediId: input.tediId,
			organizationId: tedi.organizationId,
			status,
			before: decodeRuntimeListCursor(input.cursor),
			limit,
		});
		return {
			approvals: rows.map((row) => normalizeApprovalRequest(row, context)),
			nextCursor: nextRuntimeEventCursor(rows, limit),
		};
	});

// Same decision gate as tediApprovals.resolve: os:approve (or settings:manage)
// for humans, mcp:memory.admin for machines.
export const approveRoute = authed.approve
	.use(AUTHZ.osApprove)
	.handler(async ({ context, input }) => {
		const tedi = await requireTediAccess(context, input.tediId);
		const metadata = nonNullRecord(input.metadata) ?? {};
		const status = runtimeApprovalResolutionStatus(input.approved);
		const approval = await getApprovalRequestById(
			context.db,
			input.approvalRequestId,
		);
		// The approval must belong to the tedi the caller was authorized for;
		// an id from another tedi or organization reads as absent.
		if (
			!approval ||
			approval.orgId !== tedi.organizationId ||
			approval.tediId !== tedi.id
		) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		// A tedi never decides an approval: it would be approving its own
		// request. Tedis decide through the Work approval plane.
		if (context.tediId || context.authType === "tedi") {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Tedis cannot resolve runtime approvals",
			);
		}
		// A durable Code Mode call resumes inside the tedi runtime; only the Home
		// approval surface drives that resume. Resolving it here would strand it.
		if (
			parseCodemodeExecuteWritePayload(approval.payload)?.executionMode ===
			"durable_call"
		) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Resolve this durable execution approval through kernelRuntime.respondApproval",
			);
		}
		const timeout = resolveRuntimeApprovalTimeout({
			status: approval.status,
			expiresAt: approval.expiresAt,
		});
		if (timeout.expired) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`This approval request has expired; timeout policy defaulted to deny (${timeout.reason})`,
			);
		}
		const resolved = await resolveApprovalRequest(
			context.db,
			input.approvalRequestId,
			{
				status,
				resolvedBy: context.user?.sub ?? context.tediId ?? "system",
				resolution: input.resolution,
			},
		);
		if (!resolved) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Failed to resolve request. It may have already been resolved.",
			);
		}
		const eventPayload = runtimeApprovalResolvedPayload({
			approved: input.approved,
			resolution: input.resolution,
			metadata,
		});
		const event = await insertRuntimeEvent(context, {
			organizationId: tedi.organizationId,
			tediId: input.tediId,
			kind: "approval.resolved",
			approvalRequestId: input.approvalRequestId,
			payload: eventPayload,
			runtimeExternalId: input.approvalRequestId,
			runtimeMetadata: {
				source: "cognitiveRuntime.approve",
				dispatch: "approval.d1.resolve",
			},
		});
		const actor = approvalAuditActor(context);
		await insertAuditEvent(context.db, {
			organizationId: tedi.organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: runtimeApprovalAuditAction({
				status,
			}),
			resourceType: "approval_request",
			resourceId: input.approvalRequestId,
			metadata: toJsonRecord({
				tediId: input.tediId,
				actionType: resolved.actionType,
				approvalStatus: status,
				resolution: input.resolution,
				runtimeEventId: event.id,
				...metadata,
			}),
		});
		// The settle hook shared with tediApprovals.resolve: executes or closes
		// a Home write, and drains a repo commit, so no run stays parked.
		// Loaded lazily: the settlement module's run store imports this router.
		const { settleHomeToolWriteApproval } =
			await import("../kernel/write-approval-settlement");
		await settleHomeToolWriteApproval(context, {
			approval: resolved,
			status,
		});
		return {
			ok: true,
			event,
		};
	});
