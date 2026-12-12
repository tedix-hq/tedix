import { getOrganizationById } from "@tedix/db/queries/organizations";
import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import {
	approvalPayloadForViewer,
	approvalPayloadForWorkViewer,
	canReadApprovalResultForWork,
	approvalReceiptForViewer,
} from "../../services/approval-result-privacy";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { disposableCleanupApprover } from "../../services/disposable-cleanup-approval";
import { approvalDecision } from "@tedix/api-contract/utils/approval-decision";
import { ensurePendingToolReviewApprovals } from "../../services/tool-review-approvals";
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

import { implement } from "@orpc/server";
import {
	ApprovalProvenanceSchema,
	type ApprovalReviewManifest,
	type ApprovalRequest,
	type ProvisionalOutcome,
	tediApprovalsContract,
} from "@tedix/api-contract/contracts/tedi-approvals";
import {
	BrowserLoginSessionSchema,
	BrowserTakeoverStatusSchema,
} from "@tedix/api-contract/schemas/tedi";
import { approverEditedPayload } from "../../services/approval-edits";
import {
	hasApprovalProvenanceRequest,
	listApprovalExecutionReceiptPage,
	listApprovalExecutionReceipts,
} from "@tedix/db/queries/approval-simulations";
import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import {
	resolveRuntimeApprovalTimeout,
	runtimeApprovalAuditAction,
	runtimeApprovalReviewSemantics,
} from "@tedix/api-contract/utils/approval-policy";
import {
	createApprovalRequest,
	createApprovalRequestWithAudit,
	createProvisionalOutcome,
	dismissOwnerToolApprovalExecution,
	ensureProvisionalPromotionApprovalRequest,
	expireStaleApprovals,
	getApprovalRequestById,
	getProvisionalOutcomeById,
	listApprovalRequests,
	listProvisionalOutcomes,
	resolveApprovalRequest,
	resolveToolCatalogApprovalRequest,
	rollbackProvisionalOutcome,
} from "@tedix/db/queries/approvals";
import { getRequestOrganizationMembership } from "../org-membership";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { SKILL_DRAFT_PROMOTION_ACTION } from "@tedix/api-contract/schemas/cognitive";
import { settleApprovedSkillDraftPromotion } from "./cognitive-skill-governance";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedis";
import type {
	TediApprovalRequest as DbApprovalRequest,
	TediProvisionalOutcome as DbProvisionalOutcome,
} from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { publishMcpListChangedEventsSoon } from "../../lib/mcp-subscriptions";
import {
	observedLearningActor,
	recordObservedLearningInteraction,
} from "../../services/learning-interaction-recorder";
import { startIncrementalLessons } from "../../services/lesson-incremental-dispatch";
import { assertOsWorkspaceVisible } from "../../services/os-workspace-visibility";
import {
	executeApprovedProvisionalPromotion,
	isApprovedProvisionalPromotion,
	provisionalOutcomeRecordHash,
	provisionalPromotionApprovalRequestId,
} from "../../services/provisional-outcome-promotion";
import { AUTHZ, userHoldsPermission } from "../orpc-authorization";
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
import { retryOwnerToolCallExecution } from "./kernel/owner-tool-approval-settlement";
import { STALE_OWNER_TOOL_RUN_MS } from "@tedix/api-contract/utils/owner-tool-execution";
import { requireOrgId } from "../org-scope";
import {
	browserLoginSession,
	getBrowserTakeoverStatus,
} from "@tedix/provisioning";
import { getProvisioningConfig } from "./tedis/helpers";
import { isSameBrowserTakeover } from "../../services/browser-takeover";
import {
	isPilotTediApprovalProposal,
	organizationInteractionPilotEnabled,
	pilotTediApprovalProposals,
} from "../../services/organization-interactions";

// =============================================================================
// IMPLEMENTER
// =============================================================================

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);
const tediOs = approvalsOs.use(withTediAuth);

// =============================================================================
// HELPERS
// =============================================================================

/**
 * Get org ID from context (user auth) or return null (service binding).
 * Service binding callers verify ownership via the record's orgId instead.
 */
function getOrganizationId(context: BaseContext): string | null {
	return context.organizationId ?? null;
}

export function canCancelOwnApproval(
	contextTediId: string | undefined,
	requestTediId: string,
): boolean {
	return Boolean(contextTediId && contextTediId === requestTediId);
}

function assertApprovalStillPending(input: {
	status: string;
	expiresAt: string;
}): void {
	const timeout = resolveRuntimeApprovalTimeout(input);
	if (!timeout.expired) return;
	throw createError(
		ErrorCodes.BAD_REQUEST,
		`This approval request has expired; timeout policy defaulted to deny (${timeout.reason})`,
	);
}

function parseApprovalPayload(value: unknown): Record<string, JsonValue> {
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

function normalizeApprovalRequest(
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

function normalizeCanonicalApprovalRequest(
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

async function approvalInputHash(row: DbApprovalRequest): Promise<string> {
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
	projectForViewer = true,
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
		actions: projectForViewer
			? actions.map((action, index) => ({
					...action,
					approval: normalizeApprovalRequest(approvals[index]!, context),
				}))
			: actions,
	};
}

export function normalizeProvisionalOutcome(
	row: DbProvisionalOutcome,
): ProvisionalOutcome {
	return {
		id: row.id,
		tediId: row.tediId,
		orgId: row.orgId,
		conversationId: row.conversationId,
		runId: row.runId,
		kind: row.kind,
		state: row.state,
		title: row.title,
		payload: parseApprovalPayload(row.payload),
		createdAt: row.createdAt,
		promotionApprovalRequestId: row.promotionApprovalRequestId,
		promotedAt: row.promotedAt,
		promotedBy: row.promotedBy,
		rolledBackAt: row.rolledBackAt,
		rolledBackBy: row.rolledBackBy,
		rollbackReason: row.rollbackReason,
	};
}

// =============================================================================
// PROCEDURES
// =============================================================================

const createProvisionalOutcomeProcedure = approvalsOs.createProvisionalOutcome
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.tediId,
			input.orgId,
		);
		if (!tedi) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Tedi is outside this organization",
			);
		}
		const created = await createProvisionalOutcome(context.db, {
			...input,
			id: crypto.randomUUID(),
			payload: toJsonRecord(input.payload),
			createdAt: new Date().toISOString(),
		});
		await insertAuditEvent(context.db, {
			organizationId: input.orgId,
			actorId: input.tediId,
			actorType: "tedi",
			action: "provisional_outcome.recorded",
			resourceType: "provisional_outcome",
			resourceId: created.id,
			metadata: { kind: input.kind },
		});
		return normalizeProvisionalOutcome(created);
	});

const listProvisionalOutcomesProcedure = authedOs.listProvisionalOutcomes
	.use(AUTHZ.memoryRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "provisional outcomes");
		if (input.tediId) {
			const tedi = await getTediByIdForOrganization(
				context.db,
				input.tediId,
				orgId,
			);
			if (!tedi) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Tedi is outside this organization",
				);
			}
		}
		const rows = await listProvisionalOutcomes(context.db, {
			orgId,
			tediId: input.tediId,
			limit: input.limit,
		});
		return { data: rows.map(normalizeProvisionalOutcome) };
	});

const requestProvisionalOutcomePromotionProcedure =
	approvalsOs.requestProvisionalOutcomePromotion
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			const outcome = await getProvisionalOutcomeById(context.db, input.id);
			if (
				!outcome ||
				outcome.orgId !== input.orgId ||
				outcome.tediId !== input.tediId
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Provisional outcome is outside the requested organization or tedi",
				);
			}
			if (outcome.state !== "provisional") {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Only a provisional outcome can request promotion",
				);
			}
			const now = new Date();
			const approvalRequestId = await provisionalPromotionApprovalRequestId(
				outcome.id,
			);
			const workflowId = `approval-${approvalRequestId}`;
			const ensured = await ensureProvisionalPromotionApprovalRequest(
				context.db,
				{
					id: approvalRequestId,
					provisionalOutcomeId: outcome.id,
					provisionalOutcomeHash: await provisionalOutcomeRecordHash(outcome),
					tediId: outcome.tediId,
					orgId: outcome.orgId,
					description: `Promote provisional ${outcome.kind}: ${outcome.title}`,
					createdAt: now.toISOString(),
					expiresAt: new Date(
						now.getTime() + input.ttlHours * 60 * 60 * 1000,
					).toISOString(),
					workflowId,
				},
			);
			if (ensured.created) {
				try {
					await context.env.APPROVAL_WORKFLOW.create({
						id: workflowId,
						params: {
							approvalRequestId,
							tediId: outcome.tediId,
							orgId: outcome.orgId,
							ttlHours: input.ttlHours,
						},
					});
				} catch (error) {
					console.error("Failed to start approval workflow", {
						exception: safeExceptionTopology(error),
					});
				}
				await insertAuditEvent(context.db, {
					organizationId: outcome.orgId,
					actorId: outcome.tediId,
					actorType: "tedi",
					action: "approval.requested",
					resourceType: "approval_request",
					resourceId: approvalRequestId,
					metadata: {
						actionType: "provisional_outcome_promotion",
						provisionalOutcomeId: outcome.id,
					},
				});
			}
			return normalizeApprovalRequest(ensured.request, context);
		});

const promoteProvisionalOutcomeProcedure = authedOs.promoteProvisionalOutcome
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "provisional outcome promotion");
		const [outcome, approval] = await Promise.all([
			getProvisionalOutcomeById(context.db, input.id),
			getApprovalRequestById(context.db, input.approvalRequestId),
		]);
		if (!outcome || outcome.orgId !== orgId)
			throw createError(ErrorCodes.NOT_FOUND, "Provisional outcome not found");
		if (
			!approval ||
			!isApprovedProvisionalPromotion(
				approval,
				outcome,
				await provisionalOutcomeRecordHash(outcome),
			)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An approved typed promotion request for this outcome is required",
			);
		const actorId =
			context.user?.sub ??
			context.gatewayEndUserId ??
			context.authType ??
			"unknown";
		const promotion = await executeApprovedProvisionalPromotion(context.db, {
			approval,
			actorId,
		});
		if (!promotion)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a provisional outcome can be promoted",
			);
		if (!promotion.replayed) {
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId,
				actorType: "user",
				action: "provisional_outcome.promoted",
				resourceType: "provisional_outcome",
				resourceId: outcome.id,
				metadata: {
					approvalRequestId: approval.id,
					executionReceiptId: promotion.receiptId,
				},
			});
		}
		return normalizeProvisionalOutcome(promotion.outcome);
	});

const rollbackProvisionalOutcomeProcedure = authedOs.rollbackProvisionalOutcome
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "provisional outcome rollback");
		const actorId =
			context.user?.sub ??
			context.gatewayEndUserId ??
			context.authType ??
			"unknown";
		const rolledBack = await rollbackProvisionalOutcome(context.db, {
			id: input.id,
			orgId,
			actorId,
			at: new Date().toISOString(),
			reason: input.reason,
		});
		if (!rolledBack)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a promoted outcome in this organization can be rolled back",
			);
		await insertAuditEvent(context.db, {
			organizationId: orgId,
			actorId,
			actorType: "user",
			action: "provisional_outcome.rolled_back",
			resourceType: "provisional_outcome",
			resourceId: input.id,
			metadata: { reason: input.reason },
		});
		return normalizeProvisionalOutcome(rolledBack);
	});

/**
 * Create an approval request (internal — called by tedi via service binding or workflow)
 */
const createApprovalProcedure = approvalsOs.create
	.use(withServiceAuth)
	.handler(async ({ input, context }) => {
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
		if (
			input?.decidableOnly &&
			context.authType === "user" &&
			!userHoldsPermission(context, "os:approve") &&
			!userHoldsPermission(context, "settings:manage")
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
			actionType: input?.actionType,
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
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) =>
		buildApprovalReviewManifest(
			context,
			requireOrgId(context, "approval manifest review"),
			input.approvalRequestIds,
		),
	);

const resolveReviewManifestProcedure = authedOs.resolveReviewManifest
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context, "approval manifest review");
		const manifest = await buildApprovalReviewManifest(
			context,
			organizationId,
			input.approvalRequestIds,
			false,
		);
		if (manifest.manifestHash !== input.expectedManifestHash) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Approval review changed; reload the manifest before deciding",
			);
		}
		const actionById = new Map(
			manifest.actions.map((action) => [action.approval.id, action]),
		);
		if (
			new Set(input.decisions.map((decision) => decision.approvalRequestId))
				.size !== input.decisions.length ||
			input.decisions.some(
				(decision) =>
					!actionById.has(decision.approvalRequestId) ||
					actionById.get(decision.approvalRequestId)?.canonicalInputHash !==
						decision.expectedCanonicalInputHash,
			)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Approval decisions do not match the reviewed manifest",
			);
		}
		const principalByApprovalId = new Map<string, string>();
		const pilotProposals = new Map<string, DbApprovalRequest>();
		const usesPilot = organizationInteractionPilotEnabled(
			context.env,
			organizationId,
		);
		const idsToValidate = new Set(
			input.decisions.map((decision) => decision.approvalRequestId),
		);
		for (const approvalRequestId of idsToValidate) {
			const row = await getApprovalRequestById(context.db, approvalRequestId);
			if (!row || row.orgId !== organizationId) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Approval review changed; reload the manifest before deciding",
				);
			}
			const reviewed = actionById.get(approvalRequestId);
			if (
				reviewed &&
				(await approvalInputHash(row)) !== reviewed.canonicalInputHash
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Approval review changed; reload the manifest before deciding",
				);
			}
			principalByApprovalId.set(
				approvalRequestId,
				resolveApprovalPrincipal(context, row),
			);
			if (usesPilot && isPilotTediApprovalProposal(row))
				pilotProposals.set(approvalRequestId, row);
		}
		const results: Array<{
			approvalRequestId: string;
			outcome: "approved" | "vetoed" | "failed" | "unknown" | "conflict";
			reason: string;
		}> = [];

		// Vetoes are durable before the first approval can execute.
		for (const decision of input.decisions.filter(
			(decision) => decision.decision === "veto",
		)) {
			const resolvedBy = principalByApprovalId.get(decision.approvalRequestId);
			if (!resolvedBy)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Missing validated approval principal",
				});
			const row = await getApprovalRequestById(
				context.db,
				decision.approvalRequestId,
			);
			const rejected = await resolveApprovalRequest(
				context.db,
				decision.approvalRequestId,
				{
					status: "rejected",
					resolvedBy,
					resolution: decision.resolution,
					expectedProposal: pilotProposals.get(decision.approvalRequestId),
				},
			);
			if (!row || !rejected) {
				results.push({
					approvalRequestId: decision.approvalRequestId,
					outcome: "conflict",
					reason: "Approval was no longer pending",
				});
				continue;
			}
			await signalApprovalWorkflow(context, rejected);
			await settleHomeToolWriteApproval(context, {
				approval: rejected,
				status: "rejected",
			});
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: resolvedBy,
				actorType: context.authType === "service-binding" ? "service" : "user",
				action: runtimeApprovalAuditAction({ status: "rejected" }),
				resourceType: "approval_request",
				resourceId: rejected.id,
				metadata: toJsonRecord({
					tediId: rejected.tediId,
					actionType: rejected.actionType,
					resolution: decision.resolution,
					reviewManifestHash: input.expectedManifestHash,
				}),
			});
			results.push({
				approvalRequestId: rejected.id,
				outcome: "vetoed",
				reason: decision.resolution ?? "Operator vetoed the action",
			});
		}

		for (const action of manifest.actions) {
			const decision = input.decisions.find(
				(candidate) =>
					candidate.approvalRequestId === action.approval.id &&
					candidate.decision === "approve",
			);
			if (!decision) continue;
			const resolvedBy = principalByApprovalId.get(action.approval.id);
			if (!resolvedBy)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Missing validated approval principal",
				});
			const row = await getApprovalRequestById(context.db, action.approval.id);
			if (!row) continue;
			const approved = await resolveApprovalRequest(context.db, row.id, {
				status: "approved",
				resolvedBy,
				resolution: decision.resolution,
				expectedProposal: pilotProposals.get(row.id),
			});
			if (!approved) {
				results.push({
					approvalRequestId: row.id,
					outcome: "conflict",
					reason: "Approval was no longer pending or is blocked",
				});
				continue;
			}
			await signalApprovalWorkflow(context, approved);
			await settleHomeToolWriteApproval(context, {
				approval: approved,
				status: "approved",
			});
			let promotionFailed = false;
			if (approved.actionType === SKILL_DRAFT_PROMOTION_ACTION) {
				try {
					await settleApprovedSkillDraftPromotion(
						context,
						approved,
						resolvedBy,
					);
				} catch (error) {
					console.error("Failed to keep approved flow draft", {
						exception: safeExceptionTopology(error),
					});
					promotionFailed = true;
				}
			}
			if (approved.actionType === "provisional_outcome_promotion") {
				try {
					const promotion = await executeApprovedProvisionalPromotion(
						context.db,
						{
							approval: approved,
							actorId: resolvedBy,
						},
					);
					if (!promotion) {
						promotionFailed = true;
					} else if (!promotion.replayed) {
						await insertAuditEvent(context.db, {
							organizationId: approved.orgId,
							actorId: resolvedBy,
							actorType: "user",
							action: "provisional_outcome.promoted",
							resourceType: "provisional_outcome",
							resourceId: promotion.outcome.id,
							metadata: {
								approvalRequestId: approved.id,
								executionReceiptId: promotion.receiptId,
							},
						});
					}
				} catch (error) {
					console.error("Failed to settle provisional promotion", {
						exception: safeExceptionTopology(error),
					});
					promotionFailed = true;
				}
			}
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: resolvedBy,
				actorType: context.authType === "service-binding" ? "service" : "user",
				action: runtimeApprovalAuditAction({ status: "approved" }),
				resourceType: "approval_request",
				resourceId: approved.id,
				metadata: toJsonRecord({
					tediId: approved.tediId,
					actionType: approved.actionType,
					reviewManifestHash: input.expectedManifestHash,
				}),
			});
			results.push({
				approvalRequestId: approved.id,
				outcome: promotionFailed ? "failed" : "approved",
				reason: promotionFailed
					? "Approval was recorded but the promotion failed"
					: "Approval was recorded and settlement was invoked",
			});
		}
		const settledManifest = await buildApprovalReviewManifest(
			context,
			organizationId,
			input.approvalRequestIds,
		);
		for (const result of results) {
			if (result.outcome !== "approved") continue;
			const settled = settledManifest.actions.find(
				(action) => action.approval.id === result.approvalRequestId,
			);
			if (settled?.approval.payload.kind !== "home_tool_write") continue;
			if (settled.execution.state === "failed") {
				result.outcome = "failed";
				result.reason = "The approved provider write recorded a failed receipt";
			} else if (settled.execution.state !== "succeeded") {
				result.outcome = "unknown";
				result.reason =
					"Approval ownership was recorded but no successful receipt exists; the provider call will not be retried automatically";
			}
		}
		return {
			manifest: settledManifest,
			results,
		};
	});

/**
 * Resolve an approval request (approve or reject)
 */
export function resolveApprovalPrincipal(
	context: Pick<
		BaseContext,
		| "authType"
		| "gatewayEndUserId"
		| "tediId"
		| "user"
		| "ownerHostSessionId"
		| "externalAgentPrincipalId"
	>,
	request: Pick<DbApprovalRequest, "payload"> &
		Partial<Pick<DbApprovalRequest, "actionType" | "tediId">>,
): string {
	if (request.actionType === "connection.personal_read") {
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the signed-in mailbox owner may decide this read",
			);
		return `user:${context.user.sub}`;
	}
	if (
		request.payload.kind === "mcp_tool_call" &&
		request.payload.requestingAgent
	) {
		const requester = request.payload.requestingAgent as Record<
			string,
			unknown
		>;
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			!context.user?.sub ||
			context.user.sub !== request.payload.approverUserId ||
			context.user.sub === requester.principalId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the designated human approver may decide this agent's exact call",
			);
		return `user:${context.user.sub}`;
	}
	// A tedi never decides its own request: someone else has to. The embedded
	// chat is the one place its runtime relays a person's click, shown by the
	// host user it carries or by the confirmation it asked that person for.
	if (
		context.tediId &&
		context.tediId === request.tediId &&
		!context.gatewayEndUserId &&
		request.actionType !== "embedded_user_confirmation"
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A tedi cannot decide its own approval request",
		);
	}
	if (
		request.payload.kind === "product_motion_rig_admission_v1" ||
		request.payload.kind === "payment_budget_override"
	) {
		if (context.authType !== "user" || context.tediId || !context.user?.sub) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This approval requires an authenticated human approver",
			);
		}
		return `user:${context.user.sub}`;
	}
	if (context.gatewayEndUserId) return `user:${context.gatewayEndUserId}`;
	return context.user?.sub ?? context.authType ?? "unknown";
}

// The same interned guard the approval-rules manage/sweep surface uses:
// os:approve (or settings:manage) for humans, mcp:memory.admin for machines.
// `approvalRules.apply` invokes this procedure per match, so the two guards
// must stay identical.
const resolveProcedure = authedOs.resolve
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = getOrganizationId(context);

		const observed = await getApprovalRequestById(context.db, input.id);
		if (!observed) {
			throw createError(ErrorCodes.NOT_FOUND, "Approval request not found");
		}
		if (orgId && observed.orgId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Access denied to this approval request",
			);
		}
		if (
			observed.actionType === "payment_budget_override" &&
			orgId !== observed.orgId
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Budget override review requires membership in its organization",
			);
		}
		if (observed.status !== "pending") {
			if (
				observed.actionType === "mcp.tool_catalog_change" &&
				observed.status === "cancelled"
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"These tools changed since this card was created. Refresh to review the latest card; no decision was recorded.",
				);
			}
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Cannot resolve request with status "${observed.status}"`,
			);
		}

		assertApprovalStillPending(observed);
		const usesPilotProposal =
			isPilotTediApprovalProposal(observed) &&
			organizationInteractionPilotEnabled(context.env, observed.orgId);
		const existing = usesPilotProposal
			? (
					await pilotTediApprovalProposals(context.env, observed.orgId, [
						observed,
					])
				)[0]!
			: observed;

		const recommendation = approvalDecision(
			normalizeCanonicalApprovalRequest(existing),
		);
		if (
			input.delegateRecommendation &&
			input.status !== recommendation.recommendation
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"The recommendation changed; refresh this request.",
			);
		}
		if (input.delegateRecommendation) {
			input.resolution = `Decide for me: ${recommendation.recommendation}. ${recommendation.reason}`;
		}
		const machineDecider = Boolean(
			context.browserAgentSeat ||
			context.externalAgentPrincipalId ||
			context.ownerHostSessionId ||
			(context.tediId &&
				!context.gatewayEndUserId &&
				existing.actionType !== "embedded_user_confirmation"),
		);
		const delegationEnabled =
			machineDecider &&
			(await getOrganizationById(context.db, existing.orgId))?.metadata
				?.delegatedApprovals?.enabled === true;
		const delegated = delegationEnabled
			? await runtimeApprovalDelegate(context, existing)
			: null;
		if (delegationEnabled && !delegated)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This approval requires its owner; no reversible internal tool class and standing delegation apply",
			);
		if (delegated && !input.resolution?.trim())
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Explain the delegated decision",
			);
		const resolvedBy = delegated
			? `${delegated.actorType}:${delegated.actorId}`
			: resolveApprovalPrincipal(context, existing);
		const edited = approverEditedPayload(context, existing, input, resolvedBy);

		const resolutionParams = {
			status: input.status,
			resolvedBy,
			policyDecider:
				!delegated &&
				!context.ownerHostSessionId &&
				!context.externalAgentPrincipalId &&
				!context.browserAgentSeat
					? context.gatewayEndUserId ||
						(context.authType === "user" && context.user?.sub)
						? {
								type: "user" as const,
								id: (context.gatewayEndUserId ?? context.user!.sub)!,
							}
						: context.tediId
							? { type: "tedi" as const, id: context.tediId }
							: undefined
					: undefined,
			resolution: input.resolution,
			...(usesPilotProposal
				? {
						expectedProposal: {
							orgId: observed.orgId,
							payload: observed.payload,
						},
					}
				: {}),
			...(delegated
				? { delegatedApproval: { ...delegated, reason: input.resolution! } }
				: {}),
			...(edited ? { payload: edited.payload } : {}),
		};
		const resolved =
			existing.actionType === "mcp.tool_catalog_change" &&
			input.status === "approved"
				? await resolveToolCatalogApprovalRequest(context.db, input.id, {
						...resolutionParams,
						status: "approved",
					})
				: await resolveApprovalRequest(context.db, input.id, resolutionParams);

		if (!resolved) {
			if (
				existing.actionType === "mcp.tool_catalog_change" &&
				typeof existing.payload.appId === "string"
			) {
				const app = await getAppByIdForOrganization(
					context.db,
					existing.payload.appId,
					existing.orgId,
				);
				if (app)
					await ensurePendingToolReviewApprovals(context.db, {
						organizationId: existing.orgId,
						appId: app.id,
						appName: app.name,
					});
				throw createError(
					ErrorCodes.CONFLICT,
					"These tools changed since this card was created. Refresh to review the latest card; no decision was recorded.",
				);
			}
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Failed to resolve request. It may have already been resolved.",
			);
		}

		if (resolved.status === "pending")
			return normalizeApprovalRequest(resolved, context);

		// Emit audit event
		await insertAuditEvent(context.db, {
			organizationId: orgId ?? existing.orgId,
			actorId: resolvedBy,
			actorType:
				delegated?.actorType ??
				(context.authType === "service-binding" ? "service" : "user"),
			action: runtimeApprovalAuditAction({ status: input.status }),
			resourceType: "approval_request",
			resourceId: input.id,
			metadata: toJsonRecord({
				tediId: resolved.tediId,
				actionType: resolved.actionType,
				resolution: input.resolution,
				delegatedRecommendation: input.delegateRecommendation === true,
				...(edited ? { approverEdits: edited.changes } : {}),
			}),
		});
		await signalApprovalWorkflow(context, resolved);
		if (
			input.status === "approved" &&
			resolved.actionType === "mcp.tool_catalog_change" &&
			typeof resolved.payload.appId === "string"
		) {
			const app = await getAppByIdForOrganization(
				context.db,
				resolved.payload.appId,
				resolved.orgId,
			);
			if (app)
				publishMcpListChangedEventsSoon(
					context.waitUntil,
					context.env,
					{
						appId: app.id,
						organizationId: resolved.orgId,
						appResolutionKeys: [
							`mcp-subdomain:${app.slug}`,
							...(app.customMcpDomain ? [`custom:${app.customMcpDomain}`] : []),
						],
					},
					[
						"notifications/tools/list_changed",
						"notifications/resources/list_changed",
					],
				);
		}

		// Home tool-write execution hook (v1): an approved "home_tool_write"
		// approval executes the SERVER-STORED call exactly once; a rejection
		// closes the Home run without executing. No-op for every other payload
		// kind. This runs strictly AFTER the pending→resolved transition above
		// (the exactly-once latch) and is fail-soft — execution failures land on
		// the Home run, never on this resolve response.
		await settleHomeToolWriteApproval(context, {
			approval: resolved,
			status: input.status,
		});
		if (
			input.status === "approved" &&
			resolved.actionType === SKILL_DRAFT_PROMOTION_ACTION
		) {
			try {
				await settleApprovedSkillDraftPromotion(context, resolved, resolvedBy);
			} catch (error) {
				console.error("Failed to keep approved flow draft", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		if (
			input.status === "approved" &&
			resolved.actionType === "provisional_outcome_promotion"
		) {
			try {
				const promotion = await executeApprovedProvisionalPromotion(
					context.db,
					{
						approval: resolved,
						actorId: resolvedBy,
					},
				);
				if (promotion && !promotion.replayed) {
					await insertAuditEvent(context.db, {
						organizationId: resolved.orgId,
						actorId: resolvedBy,
						actorType: "user",
						action: "provisional_outcome.promoted",
						resourceType: "provisional_outcome",
						resourceId: promotion.outcome.id,
						metadata: {
							approvalRequestId: resolved.id,
							executionReceiptId: promotion.receiptId,
						},
					});
				}
			} catch (error) {
				console.error("Failed to settle provisional promotion", {
					exception: safeExceptionTopology(error),
				});
			}
		}
		await recordObservedLearningInteraction(context, {
			organizationId: orgId ?? existing.orgId,
			clientEventId: `approval:${resolved.id}:${input.status}`,
			signalClass: "governance",
			eventKind: input.status === "approved" ? "accepted" : "rejected",
			surface: "tedi-approvals",
			tediId: resolved.tediId,
			issueKey: `approval:${resolved.actionType}`,
			targetType: "approval_request",
			targetId: resolved.id,
			runId: resolved.workflowId ?? undefined,
			metadata: {
				actionType: resolved.actionType,
				status: input.status,
				hadResolution: Boolean(input.resolution),
				feedbackText: input.resolution ?? null,
				...(edited
					? { editedFields: edited.changes.map((change) => change.field) }
					: {}),
			},
		});

		const actor = observedLearningActor(context);
		if (actor.actorType === "user" && actor.actorId)
			await startIncrementalLessons(context.env, resolved.orgId, actor.actorId);
		// An owner's parked tool call ran during the settle above; the person who
		// approved it sees "Done" or "Failed" in this same response.
		const settled =
			resolved.actionType === "mcp.tool_call" && input.status === "approved"
				? await getApprovalRequestById(context.db, resolved.id)
				: undefined;
		return normalizeApprovalRequest(settled ?? resolved, context);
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
	// Org-scope guard — mirror `resolveProcedure`. Without it any authenticated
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
			ErrorCodes.BAD_REQUEST,
			`Cannot cancel request with status "${existing.status}"`,
		);
	}

	const cancelledBy = context.user?.sub ?? context.authType ?? "unknown";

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
		throw createError(ErrorCodes.BAD_REQUEST, "Failed to cancel request");
	}

	await insertAuditEvent(context.db, {
		organizationId: existing.orgId,
		actorId: cancelledBy,
		actorType: context.authType === "service-binding" ? "service" : "user",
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
		const actorId = context.user?.sub ?? context.authType ?? "unknown";
		const cleared = await expireStaleApprovals(context.db, {
			organizationId: orgId,
			resolvedBy: actorId,
		});
		if (cleared > 0) {
			await insertAuditEvent(context.db, {
				organizationId: orgId,
				actorId,
				actorType: "user",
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

const getBrowserTakeoverStatusProcedure = authedOs.getBrowserTakeoverStatus
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context, "browser takeover");
		const approval = await getApprovalRequestById(context.db, input.id);
		if (!approval || approval.orgId !== orgId)
			throw createError(ErrorCodes.NOT_FOUND, "Browser takeover not found");
		if (approval.actionType !== "browser.live_view_takeover")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Approval is not a browser takeover",
			);
		const tedi = await getTediByIdForOrganization(
			context.db,
			approval.tediId,
			orgId,
		);
		const config = tedi && getProvisioningConfig(tedi, context.env);
		if (!config)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Tedi runtime is unavailable",
			);
		return BrowserTakeoverStatusSchema.parse(
			await getBrowserTakeoverStatus(config, approval.id),
		);
	});

async function tediBrowserLogin(
	context: BaseContext,
	tediId: string,
	action: "status" | "end",
) {
	const orgId = requireOrgId(context, "browser sign-in");
	const tedi = await getTediByIdForOrganization(context.db, tediId, orgId);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	const config = getProvisioningConfig(tedi, context.env);
	if (!config)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Tedi runtime is unavailable",
		);
	const result = (await browserLoginSession(config, action)) as {
		login?: unknown;
		ended?: unknown;
	};
	const login = BrowserLoginSessionSchema.nullable().parse(
		(action === "end" ? result.ended : result.login) ?? null,
	);
	// A runtime may only report its own tedi's sign-in in this organization.
	return login && login.tediId === tedi.id && login.orgId === orgId
		? { orgId, login }
		: { orgId, login: null };
}

const getBrowserLoginSessionProcedure = authedOs.getBrowserLoginSession
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => ({
		login: (await tediBrowserLogin(context, input.tediId, "status")).login,
	}));

const endBrowserLoginSessionProcedure = authedOs.endBrowserLoginSession
	.use(AUTHZ.osApprove)
	.handler(async ({ input, context }) => {
		const { orgId, login } = await tediBrowserLogin(
			context,
			input.tediId,
			"end",
		);
		await insertAuditEvent(context.db, {
			organizationId: orgId,
			actorId: context.user?.sub ?? context.authType ?? "unknown",
			actorType: "user",
			action: "tedi.browser_login.end",
			resourceType: "tedi",
			resourceId: input.tediId,
			metadata: toJsonRecord({
				approvalRequestId: login?.approvalRequestId ?? null,
				principal: login?.principal ?? null,
				siteHosts: login?.siteHosts ?? [],
			}),
		});
		return { ended: login };
	});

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
	resolve: resolveProcedure,
	retryExecution: retryExecutionProcedure,
	dismissExecution: dismissExecutionProcedure,
	cancel: cancelProcedure,
	clearExpired: clearExpiredProcedure,
});
