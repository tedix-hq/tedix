import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machines";
import { isWorkPlatformApproval } from "./work-items/platform-approval";
/**
 * oRPC Tedi Approvals Router
 * Human-in-the-loop approval queue for tedi governance
 *
 * REST Endpoints:
 * POST   /tedi-approvals                  - Create approval request (internal/service)
 * GET    /tedi-approvals                  - List approval requests (user auth)
 * GET    /tedi-approvals/{id}             - Get approval request (user auth)
 * POST   /tedi-approvals/{id}/resolve     - Resolve approval request (user auth)
 */

import {
	approvalPayloadForWorkViewer,
	canReadApprovalResultForWork,
	approvalReceiptForViewer,
} from "../../services/approval-result-privacy";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { disposableCleanupApprover } from "../../services/disposable-cleanup-approval";
import { implement } from "@orpc/server";
import {
	ApprovalProvenanceSchema,
	tediApprovalsContract,
} from "@tedix/api-contract/contracts/tedi-approvals";
import {
	hasApprovalProvenanceRequest,
	listApprovalExecutionReceiptPage,
} from "@tedix/db/queries/approval-simulations";
import { runtimeApprovalAuditAction } from "@tedix/api-contract/utils/runtime-approval-authority";
import {
	createApprovalRequest,
	createApprovalRequestWithAudit,
	expireStaleApprovals,
	resolveApprovalRequest,
} from "@tedix/db/queries/approvals";
import { dismissOwnerToolApprovalExecution } from "@tedix/db/queries/owner-tool-approval-execution";
import {
	getApprovalRequestById,
	listApprovalRequests,
} from "@tedix/db/queries/approval-reads";
import { getRequestOrganizationMembership } from "../org-membership";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { toJsonRecord } from "@tedix/db/utils/json";
import { auditActor } from "../audit-helpers";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import { assertOsWorkspaceVisible } from "../../services/os-workspace-visibility";
import {
	AUTHZ,
	userHoldsPermission,
	withAuthorization,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	withAuth,
	withServiceAuth,
	withTediAuth,
} from "../orpc-forwarded-identity";
import {
	settleHomeToolWriteApproval,
	signalApprovalWorkflow,
} from "./kernel/write-approval-settlement";
import { retryOwnerToolCallExecution } from "./kernel/owner-tool-settle";
import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import { requireOrgId } from "../org-scope";
import { isSameBrowserTakeover } from "../../services/browser-takeover";
import { pilotTediApprovalProposals } from "../../services/organization-interactions";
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
import { resolveApprovalProcedure } from "./tedi-approval-resolve";
import { resolveReviewManifestProcedure } from "./tedi-approval-resolve-manifest";
import {
	endBrowserLoginSessionProcedure,
	getBrowserLoginSessionProcedure,
	getBrowserTakeoverStatusProcedure,
} from "./tedi-browser-login";
import {
	createProvisionalOutcomeProcedure,
	listProvisionalOutcomesProcedure,
	promoteProvisionalOutcomeProcedure,
	requestProvisionalOutcomePromotionProcedure,
	rollbackProvisionalOutcomeProcedure,
} from "./tedi-provisional-outcomes";

// =============================================================================
// IMPLEMENTER
// =============================================================================

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);
const tediOs = approvalsOs.use(withTediAuth);

// =============================================================================
// HELPERS
// =============================================================================

export function canCancelOwnApproval(
	contextTediId: string | undefined,
	requestTediId: string,
): boolean {
	return Boolean(contextTediId && contextTediId === requestTediId);
}

// =============================================================================
// PROCEDURES
// =============================================================================

/**
 * Create an approval request (internal — called by tedi via service binding or workflow)
 */
const createApprovalProcedure = approvalsOs.create
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		if (isWorkPlatformApproval(toJsonRecord(input.payload)))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Platform calls use the Work approval route",
			);
		const now = new Date();
		const expiresAt = new Date(now.getTime() + input.ttlHours * 60 * 60 * 1000);
		const id = crypto.randomUUID();
		const workflowId = `approval-${id}`;

		if (input.replacesApprovalRequestId) {
			const previous = await getApprovalRequestById(
				context.db,
				input.replacesApprovalRequestId,
			);
			if (
				!previous ||
				previous.orgId !== input.orgId ||
				!isSameBrowserTakeover(previous, input)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only a takeover for the same tedi, organization and browser session can be replaced",
				);
			}
			if (previous.status === "pending") {
				const cancelled = await resolveApprovalRequest(
					context.db,
					previous.id,
					{
						status: "cancelled",
						resolvedBy: input.tediId,
						resolution: `Replaced by browser takeover ${id}`,
					},
				);
				if (!cancelled)
					throw createError(
						ErrorCodes.CONFLICT,
						"Browser takeover changed during replacement",
					);
				await signalApprovalWorkflow(context, cancelled);
			}
		}

		const cleanupApprover = await disposableCleanupApprover(context.db, input);
		const data = {
			id,
			tediId: input.tediId,
			orgId: input.orgId,
			actionType: input.actionType,
			description: input.description,
			payload: toJsonRecord(input.payload),
			createdAt: now.toISOString(),
			expiresAt: expiresAt.toISOString(),
			workflowId,
		};
		const request = cleanupApprover
			? await createApprovalRequestWithAudit(
					context.db,
					{
						...data,
						automaticApproval: {
							tediId: cleanupApprover,
							reason:
								"Owning tedi approved cancellation of its low-risk disposable agent Work; no active Attempt. Evidence and expired Attempts are preserved.",
						},
					},
					{
						organizationId: input.orgId,
						actorId: cleanupApprover,
						actorType: "tedi",
						action: "approval.approved",
						resourceType: "approval_request",
						resourceId: id,
						metadata: {
							source: "disposable_work_cleanup",
							workItemId: String(input.payload.workItemId),
						},
					},
				)
			: await createApprovalRequest(context.db, data);

		// The row exists before the Workflow can read it, closing the startup race.
		try {
			await context.env.APPROVAL_WORKFLOW.create({
				id: workflowId,
				params: {
					approvalRequestId: id,
					tediId: input.tediId,
					orgId: input.orgId,
					ttlHours: input.ttlHours,
				},
			});
		} catch (error) {
			console.error("Failed to start approval workflow", {
				exception: safeExceptionTopology(error),
			});
		}

		// Emit audit event
		await insertAuditEvent(context.db, {
			organizationId: input.orgId,
			actorId: input.tediId,
			actorType: "tedi",
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId: id,
			metadata: {
				actionType: input.actionType,
				description: input.description,
				ttlHours: input.ttlHours,
			},
		});
		return normalizeApprovalRequest(request, context);
	});

/**
 * List approval requests (user auth — Tedix OS Activity)
 */
const listApprovalsProcedure = authedOs.list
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
const getByIdProcedure = authedOs.getById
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

const getProvenanceProcedure = authedOs.getProvenance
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

const getReviewManifestProcedure = authedOs.getReviewManifest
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

/**
 * Try an approved owner tool call once more after a platform-side failure.
 * The retry runs under the same rules as the approval itself: requester and
 * approver are re-checked, the gateway re-matches the receipt, and it runs
 * at most once more.
 */
const retryExecutionProcedure = authedOs.retryExecution
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);
		const existing = await getApprovalRequestById(context.db, input.id);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		if (orgId && existing.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		const retriedBy = context.user?.sub;
		if (!retriedBy)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in owner or admin can try an approved call again",
			);
		const member = await getRequestOrganizationMembership(
			context,
			existing.orgId,
			retriedBy,
		);
		if (
			member?.status !== "active" ||
			!["owner", "admin"].includes(member.role)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can try an approved call again",
			);
		const outcome = await retryOwnerToolCallExecution(context, {
			approval: existing,
			retriedBy,
		});
		if (typeof outcome === "string") {
			const refusal: Record<typeof outcome, string> = {
				not_owner_tool_call:
					"Only an approved tool call that the platform runs can be tried again",
				not_failed: "This call did not fail, so there is nothing to try again",
				still_running: "This call is running now; check back in a few minutes",
				not_retryable:
					"This call was refused by its target or the target changed; request a new approval instead",
				expired:
					"This approval's window has passed, so it cannot run again; ask the agent to request a new approval",
				requester_must_retry:
					"Only the agent that asked can send this call again, under its own connection access; dismiss it here",
				outcome_unknown:
					"This call may already have reached its target before the run was cut off, so it is not run again; check the target, then dismiss it",
				dismissed: "This call was dismissed, so it does not run again",
				claim_lost:
					"This call could not be claimed for a retry: it may have expired, been consumed, or be running now",
			};
			throw createError(ErrorCodes.BAD_REQUEST, refusal[outcome]);
		}
		// The replay re-reads a gateway catalog and can outlast a client's
		// timeout. Once claimed it finishes after this response; a client that
		// waits sees "Running now" and the recorded result on its next read.
		if (context.waitUntil) context.waitUntil(outcome.run);
		else await outcome.run;
		const updated = await getApprovalRequestById(context.db, existing.id);
		return normalizeApprovalRequest(updated ?? existing, context);
	});

/**
 * Clear an approved owner call whose continuation is queued or whose last run
 * failed or was cut off. Only an active owner or admin may; the dismissal is
 * recorded on the request and in the audit log, and the call never runs again.
 */
const dismissExecutionProcedure = authedOs.dismissExecution
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);
		const existing = await getApprovalRequestById(context.db, input.id);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		if (orgId && existing.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		const dismissedBy = context.user?.sub;
		if (!dismissedBy)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a signed-in owner or admin can dismiss an approved call",
			);
		const member = await getRequestOrganizationMembership(
			context,
			existing.orgId,
			dismissedBy,
		);
		if (
			member?.status !== "active" ||
			!["owner", "admin"].includes(member.role)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can dismiss an approved call",
			);
		const now = new Date();
		const dismissed = await dismissOwnerToolApprovalExecution(context.db, {
			id: existing.id,
			organizationId: existing.orgId,
			now: now.toISOString(),
			dismissedBy,
			staleBefore: new Date(
				now.getTime() - STALE_OWNER_TOOL_RUN_MS,
			).toISOString(),
		});
		if (!dismissed)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only an approved call whose continuation is queued or whose last run failed or was cut off can be dismissed; a running call keeps going",
			);
		await insertAuditEvent(context.db, {
			organizationId: existing.orgId,
			actorId: dismissedBy,
			actorType: "user",
			action: "approval.execution_dismissed",
			resourceType: "approval_request",
			resourceId: existing.id,
			metadata: toJsonRecord({
				tediId: existing.tediId,
				actionType: existing.actionType,
			}),
		});
		const updated = await getApprovalRequestById(context.db, existing.id);
		return normalizeApprovalRequest(updated ?? existing, context);
	});

/**
 * Cancel a pending approval request (tedi withdraws its own request)
 */
const cancelProcedure = tediOs.cancel.handler(async ({ input, context }) => {
	const orgId = getOrganizationId(context);

	const existing = await getApprovalRequestById(context.db, input.id);
	if (!existing) {
		throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
	}
	// Org-scope guard — mirror `resolveApprovalProcedure`. Without it any authenticated
	// tedi who learns an approval UUID from another org could cancel it,
	// closing that org's Home run before its gated write executes (cross-org DoS).
	if (orgId && existing.orgId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Access denied to this approval request",
		);
	}
	if (!canCancelOwnApproval(context.tediId, existing.tediId)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the requesting tedi can cancel this approval request",
		);
	}
	if (existing.status !== "pending") {
		throw createError(
			ErrorCodes.CONFLICT,
			`Cannot cancel request with status "${existing.status}"`,
		);
	}

	// The ownership check above proves context.tediId equals the requester.
	const cancelledBy = existing.tediId;

	const cancelled = await resolveApprovalRequest(context.db, input.id, {
		status: "cancelled",
		resolvedBy: cancelledBy,
		resolution: input.reason
			? `Cancelled: ${input.reason}`
			: "Cancelled by requester",
	});
	if (cancelled) {
		await recordObservedLearningInteraction(context, {
			organizationId: orgId ?? existing.orgId,
			clientEventId: `approval:${cancelled.id}:cancelled`,
			signalClass: "governance",
			eventKind: "undone",
			surface: "tedi-approvals",
			tediId: cancelled.tediId,
			issueKey: `approval:${cancelled.actionType}`,
			targetType: "approval_request",
			targetId: cancelled.id,
			runId: cancelled.workflowId ?? undefined,
			metadata: {
				actionType: cancelled.actionType,
				status: "cancelled",
				hadReason: Boolean(input.reason),
			},
		});
	}

	if (!cancelled) {
		throw createError(ErrorCodes.CONFLICT, "Failed to cancel request");
	}

	await insertAuditEvent(context.db, {
		organizationId: existing.orgId,
		actorId: cancelledBy,
		actorType: "tedi",
		action: runtimeApprovalAuditAction({ status: "cancelled" }),
		resourceType: "approval_request",
		resourceId: input.id,
		metadata: toJsonRecord({
			tediId: existing.tediId,
			actionType: existing.actionType,
			reason: input.reason,
		}),
	});
	await signalApprovalWorkflow(context, cancelled);

	// A cancelled "home_tool_write" approval closes the Home run without
	// executing — same non-execution path as a rejection.
	await settleHomeToolWriteApproval(context, {
		approval: cancelled,
		status: "cancelled",
	});

	return normalizeApprovalRequest(cancelled, context);
});

/** An expired request was never approved; this only takes it off the list. */
const clearExpiredProcedure = authedOs.clearExpired
	.use(AUTHZ.osApprove)
	.handler(async ({ context }) => {
		const orgId = requireOrgId(context, "clearing expired approvals");
		const { actorId, actorType } = auditActor(context);
		const cleared = await expireStaleApprovals(context.db, {
			organizationId: orgId,
			resolvedBy: actorId,
		});
		if (cleared > 0) {
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId,
				actorType,
				action: runtimeApprovalAuditAction({ status: "expired" }),
				resourceType: "approval_request",
				resourceId: orgId,
				metadata: toJsonRecord({ cleared, source: "clear_expired" }),
			});
		}
		return { cleared };
	});

// =============================================================================
// CONTRACT ROUTER
// =============================================================================

export const tediApprovalsContractRouter = approvalsOs.router({
	getBrowserTakeoverStatus: getBrowserTakeoverStatusProcedure,
	getBrowserLoginSession: getBrowserLoginSessionProcedure,
	endBrowserLoginSession: endBrowserLoginSessionProcedure,
	createProvisionalOutcome: createProvisionalOutcomeProcedure,
	listProvisionalOutcomes: listProvisionalOutcomesProcedure,
	requestProvisionalOutcomePromotion:
		requestProvisionalOutcomePromotionProcedure,
	promoteProvisionalOutcome: promoteProvisionalOutcomeProcedure,
	rollbackProvisionalOutcome: rollbackProvisionalOutcomeProcedure,
	create: createApprovalProcedure,
	list: listApprovalsProcedure,
	getById: getByIdProcedure,
	getReviewManifest: getReviewManifestProcedure,
	getProvenance: getProvenanceProcedure,
	resolveReviewManifest: resolveReviewManifestProcedure,
	resolve: resolveApprovalProcedure,
	retryExecution: retryExecutionProcedure,
	dismissExecution: dismissExecutionProcedure,
	cancel: cancelProcedure,
	clearExpired: clearExpiredProcedure,
});
