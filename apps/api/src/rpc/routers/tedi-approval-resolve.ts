import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machines";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { ownerToolCallDelegationRule } from "@tedix/api-contract/utils/delegated-approvals";
import { runtimeApprovalDelegate } from "../../services/delegated-runtime-approval";
import { approvalDecision } from "@tedix/api-contract/utils/approval-decision";
import { ensurePendingToolReviewApprovals } from "../../services/tool-review-approvals";
import { implement } from "@orpc/server";
import { tediApprovalsContract } from "@tedix/api-contract/contracts/tedi-approvals";
import { approverEditedPayload } from "../../services/approval-edits";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals";
import { resolveToolCatalogApprovalRequest } from "@tedix/db/queries/tool-review-approvals";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { isWorkPlatformApproval } from "./work-items/platform-approval";
import {
	isPilotTediApprovalProposal,
	organizationInteractionPilotEnabled,
	pilotTediApprovalProposals,
} from "../../services/organization-interactions";
import {
	approvalAuditActorType,
	assertApprovalReviewAuthority,
	assertApprovalStillPending,
	getOrganizationId,
	resolveApprovalPrincipal,
} from "./tedi-approval-decision";
import {
	normalizeApprovalRequest,
	normalizeCanonicalApprovalRequest,
} from "./tedi-approval-payload";
import { settleResolvedApproval } from "./tedi-approval-settlement";

const approvalsOs = implement(tediApprovalsContract).$context<BaseContext>();
const authedOs = approvalsOs.use(withAuth);

// Keep the approval-rules sweep's machine scope and ordinary OS approval
// authority. A machine write has a narrower, owner-specific decision path.
export const resolveApprovalProcedure = authedOs.resolve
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
		await assertApprovalReviewAuthority(context, observed);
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
				ErrorCodes.CONFLICT,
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
		if (delegationEnabled && !delegated) {
			const rule =
				existing.actionType === "mcp.tool_call"
					? ownerToolCallDelegationRule(existing.payload, existing.orgId)
					: undefined;
			throw createError(
				ErrorCodes.FORBIDDEN,
				rule && !rule.eligible
					? `This approval requires its owner: ${rule.reason} (rule ${rule.rule}, from ${rule.source})`
					: "This approval requires its owner; no reversible internal tool class and standing delegation apply",
			);
		}
		if (delegated && !input.resolution?.trim())
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Explain the delegated decision",
			);
		const resolvedBy = delegated
			? `${delegated.actorType}:${delegated.actorId}`
			: resolveApprovalPrincipal(context, existing);
		if (
			isWorkPlatformApproval(existing.payload) &&
			(input.delegateRecommendation ||
				(input.edits && Object.keys(input.edits).length))
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Decide this exact platform call without editing or delegation",
			);
		const edited =
			existing.actionType === HOME_MACHINE_WRITE_ACTION
				? undefined
				: approverEditedPayload(context, existing, input, resolvedBy);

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
			...(usesPilotProposal || isWorkPlatformApproval(existing.payload)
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
			...(existing.actionType === HOME_MACHINE_WRITE_ACTION &&
			input.status === "approved"
				? { machineWriteScope: "once" as const, expectedProposal: existing }
				: edited
					? { payload: edited.payload }
					: {}),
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
				ErrorCodes.CONFLICT,
				"Failed to resolve request. It may have already been resolved.",
			);
		}

		if (resolved.status === "pending")
			return normalizeApprovalRequest(resolved, context);

		await settleResolvedApproval(context, resolved, {
			organizationId: orgId ?? existing.orgId,
			actorId: resolvedBy,
			actorType:
				delegated?.actorType ?? approvalAuditActorType(context.authType),
			status: input.status,
			resolution: input.resolution,
			delegatedRecommendation: input.delegateRecommendation === true,
			approverEdits: edited?.changes,
		});
		// An owner's parked tool call ran during the settle above; the person who
		// approved it sees "Done" or "Failed" in this same response.
		const settled =
			resolved.actionType === "mcp.tool_call" && input.status === "approved"
				? await getApprovalRequestById(context.db, resolved.id)
				: undefined;
		return normalizeApprovalRequest(settled ?? resolved, context);
	});
