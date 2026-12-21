import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { implement } from "@orpc/server";
import {
	type ProvisionalOutcome,
	tediApprovalsContract,
} from "@tedix/api-contract/contracts/tedi-approvals";
import {
	createProvisionalOutcome,
	ensureProvisionalPromotionApprovalRequest,
	getProvisionalOutcomeById,
	listProvisionalOutcomes,
	rollbackProvisionalOutcome,
} from "@tedix/db/queries/provisional-outcomes";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { TediProvisionalOutcome as DbProvisionalOutcome } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	executeApprovedProvisionalPromotion,
	isApprovedProvisionalPromotion,
	provisionalOutcomeRecordHash,
	provisionalPromotionApprovalRequestId,
} from "../../services/provisional-outcome-promotion";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { withServiceAuth } from "../service-auth";
import { requireOrgId } from "../org-scope";
import {
	normalizeApprovalRequest,
	parseApprovalPayload,
} from "./tedi-approval-payload";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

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

export const createProvisionalOutcomeProcedure =
	approvalsOs.createProvisionalOutcome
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

export const listProvisionalOutcomesProcedure = authedOs.listProvisionalOutcomes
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

export const requestProvisionalOutcomePromotionProcedure =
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

export const promoteProvisionalOutcomeProcedure =
	authedOs.promoteProvisionalOutcome
		.use(AUTHZ.osApprove)
		.handler(async ({ input, context }) => {
			const orgId = requireOrgId(context, "provisional outcome promotion");
			const [outcome, approval] = await Promise.all([
				getProvisionalOutcomeById(context.db, input.id),
				getApprovalRequestById(context.db, input.approvalRequestId),
			]);
			if (!outcome || outcome.orgId !== orgId)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provisional outcome not found",
				);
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

export const rollbackProvisionalOutcomeProcedure =
	authedOs.rollbackProvisionalOutcome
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
