import { implement, ORPCError } from "@orpc/server";
import {
	ApprovalProvenanceSchema,
	tediApprovalsContract,
} from "@tedix/api-contract/contracts/tedi-approvals";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { listApprovalExecutionReceiptPage } from "@tedix/db/queries/approval-simulations";
import {
	getApprovalRequestById,
	listApprovalRequests,
} from "@tedix/db/queries/approval-reads";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	approvalPayloadForWorkViewer,
	approvalReceiptForViewer,
	canReadApprovalResultForWork,
} from "../../services/approval-result-privacy";
import { assertOsWorkspaceVisible } from "../../services/os-workspace-visibility";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	AUTHZ,
	userHoldsPermission,
	withAuthorization,
} from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { requireOrgId } from "../org-scope";
import {
	approvalInputHash,
	buildApprovalReviewManifest,
	reviewableApproval,
	normalizeCanonicalApprovalRequest,
	parseApprovalPayload,
} from "./tedi-approval-payload";
import {
	assertApprovalReviewAuthority,
	getOrganizationId,
	resolveApprovalPrincipal,
} from "./tedi-approval-decision";
import { approvalDecisions } from "./tedi-approval-decided-by";
import { parseOwnerToolCallPayload } from "./kernel/owner-tool-continuations";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

/**
 * List approval requests (user auth — Tedix OS Activity)
 */
export const listApprovalsProcedure = authedOs.list
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);

		// Service binding calls must filter by tediId (no org context available)
		if (!orgId && !input?.tediId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"tediId is required for service binding calls",
			);
		}

		const limit = input?.limit ?? 50;
		const offset = input?.offset ?? 0;
		const machineApprovalsOnly =
			input?.decidableOnly &&
			context.authType === "user" &&
			!userHoldsPermission(context, "os:approve");
		if (
			machineApprovalsOnly &&
			input?.actionType &&
			input.actionType !== HOME_MACHINE_WRITE_ACTION
		)
			return {
				data: [],
				pagination: { limit, offset, total: 0, hasMore: false },
			};

		// A workspace the caller cannot open lists nothing, like one that
		// does not exist.
		if (input?.workspaceId) {
			const workspace = orgId
				? await getOsWorkspace(context.db, {
						organizationId: orgId,
						workspaceId: input.workspaceId,
					})
				: undefined;
			const visible =
				workspace !== undefined &&
				(await assertOsWorkspaceVisible(context, workspace).then(
					() => true,
					() => false,
				));
			if (!visible)
				return {
					data: [],
					pagination: { limit, offset, total: 0, hasMore: false },
				};
		}

		const { data, total } = await listApprovalRequests(context.db, {
			orgId: orgId ?? undefined,
			id: input?.id,
			workspaceId: input?.workspaceId,
			viewerUserId:
				input?.decidableOnly && context.authType === "user"
					? context.user?.sub
					: undefined,
			tediId: input?.tediId,
			status: input?.status,
			clearableExpiredOnly: input?.clearableExpiredOnly,
			actionType: machineApprovalsOnly
				? HOME_MACHINE_WRITE_ACTION
				: input?.actionType,
			executionAttentionOnly: input?.executionAttentionOnly,
			history: input?.history,
			search: input?.search,
			searcherUserId:
				context.authType === "user" ? context.user?.sub : undefined,
			limit,
			offset,
		});

		const decidedBy =
			input?.history && orgId
				? await approvalDecisions(context, orgId, data)
				: undefined;

		return {
			data: await Promise.all(
				data.map(async (row) => {
					const request = await reviewableApproval(row, context);
					const decision = decidedBy?.get(row.id);
					return decision ? { ...request, decision } : request;
				}),
			),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + limit < total,
			},
		};
	});

/**
 * Get a single approval request by ID
 */
export const getByIdProcedure = authedOs.getById
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);

		const request = await getApprovalRequestById(
			context.db,
			input.id,
			orgId ?? undefined,
		);
		if (!request) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}

		const detail = await reviewableApproval(
			request,
			context,
			normalizeCanonicalApprovalRequest(
				request,
				await approvalPayloadForWorkViewer(context, {
					...request,
					payload: parseApprovalPayload(request.payload),
				}),
			),
		);
		const transport = parseOwnerToolCallPayload(request.payload)?.target
			.transport;
		if (
			detail.status !== "pending" ||
			detail.review.decisionMode !== "approve_or_reject" ||
			detail.review.timeout.expired ||
			detail.approvalBlocker ||
			detail.actionType !== "mcp.tool_call" ||
			(transport !== "mcp" && transport !== "external") ||
			context.authType !== "user" ||
			context.tediId ||
			context.externalAgentPrincipalId ||
			context.ownerHostSessionId ||
			context.browserAgentSeat
		)
			return detail;

		// Use the same decision authority and designated approver as resolve.
		try {
			await assertApprovalReviewAuthority(context, request);
			resolveApprovalPrincipal(context, request);
		} catch (error) {
			if (error instanceof ORPCError && error.code === "FORBIDDEN")
				return detail;
			throw error;
		}
		return { ...detail, providerReviewHash: await approvalInputHash(request) };
	});

export const getProvenanceProcedure = authedOs.getProvenance
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const scope = {
			organizationId: requireOrgId(context, "approval provenance"),
			approvalRequestId: input.approvalRequestId,
		};
		const request = await getApprovalRequestById(
			context.db,
			scope.approvalRequestId,
			scope.organizationId,
		);
		if (!request) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		const mayReadResult = await canReadApprovalResultForWork(context, request);
		const executionReceipts = await listApprovalExecutionReceiptPage(
			context.db,
			scope,
			input.executionReceipts,
		);
		return ApprovalProvenanceSchema.parse({
			approvalRequestId: input.approvalRequestId,
			executionReceipts: {
				...executionReceipts,
				records: executionReceipts.records.map((receipt) => ({
					...approvalReceiptForViewer(receipt, mayReadResult),
					evidenceKind: "execution_receipt",
				})),
			},
		});
	});

export const getReviewManifestProcedure = authedOs.getReviewManifest
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Machine writes require the authenticated computer owner. Other requests require OS approval authority.",
			},
			"mcp:memory.admin",
		),
	)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "approval manifest review");
		return buildApprovalReviewManifest(
			context,
			orgId,
			input.approvalRequestIds,
			{
				assertAccess: (request) =>
					assertApprovalReviewAuthority(context, request),
			},
		);
	});
