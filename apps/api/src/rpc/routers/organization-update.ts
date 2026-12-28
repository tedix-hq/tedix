import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getRequestOrganizationMembership } from "../org-membership";
import { auditActor } from "../audit-helpers";
import { requireProposalTriageOwner } from "./work-items/triage-policy";
import { isOAuthClientToken } from "@tedix/auth/jwt";
import { getDescopeManagement } from "../../lib/descope-management";
import { validateEmbeddedTediSelection } from "../../services/embedded-tedi-selection";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import {
	isSlugAvailable as checkSlugAvailable,
	getOrganizationById,
	updateOrganization,
} from "@tedix/db/queries/organizations/records";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import { renameOrganizationUnifiedGateway } from "../../lib/organization-mcp-gateway";
import { OrganizationGatewaySlugConflictError } from "../../lib/organization-mcp-gateway-slug";
import { AUTHZ, isPersonWithCurrentRole } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import {
	authedOrganizationsOs,
	requireOrganizationAccess,
	requireAdminOrOwner,
	mapOrgToContract,
} from "./organizations-base";
import { assertGithubWorkstationCredentialsAuthority } from "./organization-create";
import { renameDescopeTenant } from "./organizations-descope-membership";

/**
 * Contract-based update procedure implementation
 */
export const updateOrganizationContract = authedOrganizationsOs.update
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		if (
			(input.metadata?.providerCustomerKey !== undefined ||
				(input.metadata && "providerOnboarding" in input.metadata)) &&
			!isPlatformPrincipal(context)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only platform authority can bind provider customer identity",
			);
		}

		assertGithubWorkstationCredentialsAuthority(context, input.metadata);

		const { db } = context;
		const { organizationId, ...updates } = input;

		requireOrganizationAccess(context, organizationId);
		requireAdminOrOwner(context);
		const updatingGatewayGrant =
			updates.metadata?.gatewayVerification !== undefined;
		const updatingGmailDraft = updates.metadata?.workGmailDraft !== undefined;
		if (
			updates.metadata?.agentBrowserChat !== undefined ||
			updatingGatewayGrant ||
			updatingGmailDraft
		) {
			const member =
				context.authType === "user" &&
				!context.externalAgentPrincipalId &&
				!context.ownerHostSessionId &&
				!context.browserAgentSeat &&
				(!updatingGmailDraft ||
					(context.user && !isOAuthClientToken(context.user))) &&
				!context.tediId
					? await getRequestOrganizationMembership(
							context,
							organizationId,
							context.user?.sub ?? "",
						)
					: null;
			if (
				member?.status !== "active" ||
				member.kind !== "human" ||
				(member.role !== "owner" &&
					(updatingGatewayGrant ||
						updatingGmailDraft ||
						member.role !== "admin"))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					updatingGmailDraft
						? "Gmail test draft settings require an active human organization owner"
						: updatingGatewayGrant
							? "Gateway verification grants require an active human organization owner"
							: "Test Chat grants require an active human organization owner or admin",
				);
		}
		if (
			updates.metadata?.sensitiveDataEgressApproval !== undefined &&
			!isPersonWithCurrentRole(context)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"An owner or admin changes the fetch approval setting in Tedix OS",
			);
		if (
			updates.metadata?.delegatedApprovals !== undefined &&
			(context.userRole !== "owner" || !isPersonWithCurrentRole(context))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Delegated approval settings require the human organization owner",
			);
		if (updates.metadata?.workProposalTriage !== undefined)
			await requireProposalTriageOwner(context, organizationId);
		if (updates.metadata?.delegatedApprovals !== undefined) {
			const member = await getRequestOrganizationMembership(
				context,
				organizationId,
				context.user?.sub ?? "",
			);
			if (
				member?.status !== "active" ||
				member.role !== "owner" ||
				member.kind !== "human"
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Delegated approval settings require an active human organization owner",
				);
		}
		if (
			updates.metadata?.chatGuestLinks !== undefined &&
			(context.userRole !== "owner" || !isPersonWithCurrentRole(context))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the organization owner turns guest links on or off",
			);
		if (
			updates.metadata?.agentRequestApprovals !== undefined &&
			(context.userRole !== "owner" || !isPersonWithCurrentRole(context))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Agent request approval policy requires the human organization owner's decision",
			);

		if (
			updates.metadata?.portfolioBuckets !== undefined &&
			context.userRole !== "owner"
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the organization owner can change portfolio sections",
			);
		}

		const existing = await getOrganizationById(db, organizationId);
		if (!existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}

		// Check slug availability if changing
		if (updates.slug && updates.slug !== existing.slug) {
			const available = await checkSlugAvailable(
				db,
				updates.slug,
				organizationId,
			);
			if (!available) {
				throw createError(
					ErrorCodes.CONFLICT,
					`Slug "${updates.slug}" is already taken`,
				);
			}
			// The handle is the address of the org's MCP gateway too. Move it
			// before the row changes, so a refused move leaves both consistent
			// instead of renaming the org away from a gateway it still owns.
			const existingGateway = (
				await getOrganizationAggregatorGateways(db, [organizationId])
			).get(organizationId);
			try {
				await renameOrganizationUnifiedGateway(db, context.env, {
					organizationId,
					organizationName: updates.name ?? existing.name,
					currentGatewaySlug: existingGateway?.slug,
					nextOrganizationSlug: updates.slug,
				});
			} catch (error) {
				if (error instanceof OrganizationGatewaySlugConflictError) {
					throw createError(ErrorCodes.CONFLICT, error.message);
				}
				console.error("[Organizations] Unified MCP gateway rename failed", {
					exception: safeExceptionTopology(error),
				});
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Workspace gateway rename is incomplete. Please retry.",
				);
			}
		}

		// MERGE metadata rather than replace it. `metadata` is one JSON column
		// holding both profile fields and browser enforcement config
		// (`browserEgress` allow/deny hostnames, read straight from D1 by the runtime). The
		// contract schema lists only the profile fields, so zod strips the rest
		// off the input, and a wholesale write would drop enforcement with no
		// error and no audit event — the org profile form sends just
		// `{website, contactEmail}` and would erase everything else.
		//
		// Shallow is sufficient: callers only ever send whole leaf profile
		// fields. Inference admission policy is stored in explicit billing-policy
		// rows and never passes through this profile update path.
		if (updates.metadata?.tediWidget?.tediSelection)
			await validateEmbeddedTediSelection(
				context,
				organizationId,
				updates.metadata.tediWidget.tediSelection,
			);
		// Sync the tenant name with a partial update.
		// An unchanged name may differ there because another tenant holds it.
		if (
			existing.descopeTenantId &&
			updates.name &&
			updates.name !== existing.name
		) {
			const mgmt = getDescopeManagement(context.env);
			if (mgmt)
				await renameDescopeTenant(mgmt, {
					name: updates.name,
					tenantId: existing.descopeTenantId,
				});
		}

		const setting = updates.metadata?.sensitiveDataEgressApproval;
		const actor = auditActor(context);
		const policyAuditActions = [
			["agentRequestApprovals", "organization.agent_request_approvals_changed"],
			["chatGuestLinks", "organization.chat_guest_links_changed"],
			["workProposalTriage", "organization.work_proposal_triage_changed"],
			["agentBrowserChat", "organization.agent_browser_chat_changed"],
			["gatewayVerification", "organization.gateway_verification_changed"],
			["workGmailDraft", "organization.work_gmail_draft_changed"],
		] as const;
		const policyAuditEvents = policyAuditActions.flatMap(([key, action]) => {
			const value = updates.metadata?.[key];
			const previousValue = existing.metadata?.[key] ?? null;
			if (
				value === undefined ||
				stableStringify(value) === stableStringify(previousValue)
			)
				return [];
			return [
				{
					organizationId,
					actorId: actor.actorId,
					actorType: actor.actorType,
					action,
					resourceType: "organization",
					resourceId: organizationId,
					metadata: { previousValue, value },
				},
			];
		});
		const updated = await updateOrganization(
			db,
			organizationId,
			{
				...updates,
				...(updates.metadata
					? { metadata: { ...(existing.metadata ?? {}), ...updates.metadata } }
					: {}),
			},
			[
				...policyAuditEvents,
				...(updates.metadata?.delegatedApprovals !== undefined
					? [
							{
								organizationId,
								actorId: actor.actorId,
								actorType: actor.actorType,
								action: "organization.delegated_approvals_changed",
								resourceType: "organization",
								resourceId: organizationId,
								metadata: {
									previousValue: existing.metadata?.delegatedApprovals ?? null,
									value: updates.metadata.delegatedApprovals,
								},
							},
						]
					: []),
				...(setting === undefined ||
				setting === (existing.metadata?.sensitiveDataEgressApproval === true)
					? []
					: [
							{
								organizationId,
								actorId: actor.actorId,
								actorType: actor.actorType,
								action: "organization.sensitive_data_egress_approval_changed",
								resourceType: "organization",
								resourceId: organizationId,
								metadata: {
									previousValue:
										existing.metadata?.sensitiveDataEgressApproval === true,
									enabled: setting,
								},
							},
						]),
			],
		);

		invalidateKernelContextCache(
			context,
			organizationId,
			"organization.updated",
		);

		return mapOrgToContract(updated);
	});
