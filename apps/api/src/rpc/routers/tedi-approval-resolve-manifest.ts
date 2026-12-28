import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { runtimeApprovalAuditAction } from "@tedix/api-contract/utils/runtime-approval-authority";
import { getApprovalRequestsByIds } from "@tedix/db/queries/approval-reads";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import type { TediApprovalRequest as DbApprovalRequest } from "@tedix/db/schema/approvals";
import { toJsonRecord } from "@tedix/db/utils/json";
import { withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import {
	settleHomeToolWriteApproval,
	signalApprovalWorkflow,
} from "./kernel/write-approval-settlement";
import { requireOrgId } from "../org-scope";
import { isPendingHomeToolProposal } from "../../services/home-tool-proposal";
import {
	approvalInputHash,
	buildApprovalReviewManifest,
	assertApprovalCanRun,
} from "./tedi-approval-payload";
import {
	approvalAuditActorType,
	assertApprovalReviewAuthority,
	assertApprovalStillPending,
	resolveApprovalPrincipal,
} from "./tedi-approval-decision";
import { settleApprovedPromotion } from "./tedi-approval-settlement";
import {
	isSkillToolCallApproval,
	SKILL_RUN_ENDED,
	skillToolRunWaits,
} from "./skill-tool-run";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

export const resolveReviewManifestProcedure = authedOs.resolveReviewManifest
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
		const organizationId = requireOrgId(context, "approval manifest review");
		const manifest = await buildApprovalReviewManifest(
			context,
			organizationId,
			input.approvalRequestIds,
			{
				projectForViewer: false,
				assertAccess: (request) =>
					assertApprovalReviewAuthority(context, request),
			},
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
		const homeProposals = new Map<string, DbApprovalRequest>();
		const idsToValidate = new Set(
			input.decisions.map((decision) => decision.approvalRequestId),
		);
		const readApprovals = async (ids: string[]) =>
			new Map(
				(
					await getApprovalRequestsByIds(context.db, {
						orgId: organizationId,
						ids,
					})
				).map((row) => [row.id, row]),
			);
		const rowsToValidate = await readApprovals([...idsToValidate]);
		for (const approvalRequestId of idsToValidate) {
			const row = rowsToValidate.get(approvalRequestId);
			if (!row) {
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
			const decision = input.decisions.find(
				(entry) => entry.approvalRequestId === row.id,
			);
			if (
				decision?.decision === "approve_for_grant" &&
				(row.actionType !== HOME_MACHINE_WRITE_ACTION ||
					typeof row.payload.grantKey !== "string")
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"This approval has no machine grant",
				);
			await assertApprovalReviewAuthority(context, row);
			if (decision?.decision === "approve")
				await assertApprovalCanRun(row, context);
			if (row.actionType === HOME_MACHINE_WRITE_ACTION)
				assertApprovalStillPending(row);
			principalByApprovalId.set(
				approvalRequestId,
				resolveApprovalPrincipal(context, row),
			);
			if (isPendingHomeToolProposal(row))
				homeProposals.set(approvalRequestId, row);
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
			const rejected = await resolveApprovalRequest(
				context.db,
				decision.approvalRequestId,
				{
					status: "rejected",
					resolvedBy,
					resolution: decision.resolution,
					expectedProposal: homeProposals.get(decision.approvalRequestId),
				},
			);
			if (!rejected) {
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
				actorType: approvalAuditActorType(context.authType),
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

		// Read again after the vetoes, so approvals act on the current rows.
		const rowsToApprove = await readApprovals(
			input.decisions
				.filter((decision) => decision.decision !== "veto")
				.map((decision) => decision.approvalRequestId),
		);
		for (const action of manifest.actions) {
			const decision = input.decisions.find(
				(candidate) =>
					candidate.approvalRequestId === action.approval.id &&
					candidate.decision !== "veto",
			);
			if (!decision) continue;
			const resolvedBy = principalByApprovalId.get(action.approval.id);
			if (!resolvedBy)
				throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
					message: "Missing validated approval principal",
				});
			const row = rowsToApprove.get(action.approval.id);
			if (!row) continue;
			if (
				isSkillToolCallApproval(row.payload) &&
				!(await skillToolRunWaits(context, row))
			) {
				results.push({
					approvalRequestId: row.id,
					outcome: "conflict",
					reason: SKILL_RUN_ENDED,
				});
				continue;
			}
			const useGrant = decision.decision === "approve_for_grant";
			const approved = await resolveApprovalRequest(context.db, row.id, {
				status: "approved",
				...(row.actionType === HOME_MACHINE_WRITE_ACTION
					? {
							machineWriteScope: useGrant
								? ("grant" as const)
								: ("once" as const),
						}
					: {}),
				resolvedBy,
				resolution: decision.resolution,
				expectedProposal:
					row.actionType === HOME_MACHINE_WRITE_ACTION
						? row
						: homeProposals.get(row.id),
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
			const promotionSucceeded = await settleApprovedPromotion(
				context,
				approved,
				resolvedBy,
			);
			await insertAuditEvent(context.db, {
				organizationId,
				actorId: resolvedBy,
				actorType: approvalAuditActorType(context.authType),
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
				outcome: promotionSucceeded ? "approved" : "failed",
				reason: promotionSucceeded
					? "Approval was recorded and settlement was invoked"
					: "Approval was recorded but the promotion failed",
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
