import { implement } from "@orpc/server";
import {
	ApprovalProvenanceSchema,
	tediApprovalsContract,
} from "@tedix/api-contract/contracts/tedi-approvals";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import {
	hasApprovalProvenanceRequest,
	listApprovalExecutionReceiptPage,
} from "@tedix/db/queries/approval-simulations";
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
import { pilotTediApprovalProposals } from "../../services/organization-interactions";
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
	buildApprovalReviewManifest,
	normalizeApprovalRequest,
	normalizeCanonicalApprovalRequest,
	parseApprovalPayload,
} from "./tedi-approval-payload";
import {
	assertApprovalReviewAuthority,
	getOrganizationId,
} from "./tedi-approval-decision";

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
			!userHoldsPermission(context, "os:approve") &&
			!userHoldsPermission(context, "settings:manage");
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
			limit,
			offset,
		});
		const proposals = await pilotTediApprovalProposals(
			context.env,
			orgId,
			data,
		);

		return {
			data: proposals.map((row) => normalizeApprovalRequest(row, context)),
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

		const request = await getApprovalRequestById(context.db, input.id);
		if (!request) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}

		// Verify org ownership for user auth callers
		if (orgId && request.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}

		const [proposal] = await pilotTediApprovalProposals(
			context.env,
			request.orgId,
			[request],
		);
		return normalizeCanonicalApprovalRequest(
			proposal!,
			await approvalPayloadForWorkViewer(context, {
				...proposal!,
				payload: parseApprovalPayload(proposal!.payload),
			}),
		);
	});

export const getProvenanceProcedure = authedOs.getProvenance
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const scope = {
			organizationId: requireOrgId(context, "approval provenance"),
			approvalRequestId: input.approvalRequestId,
		};
		if (!(await hasApprovalProvenanceRequest(context.db, scope))) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		const request = await getApprovalRequestById(
			context.db,
			input.approvalRequestId,
		);
		if (request && request.orgId !== context.organizationId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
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
