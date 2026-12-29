import { listAutomationInventory as listAutomationInventoryDb } from "@tedix/db/queries/automation-inventory";
import {
	getCustomDomain,
	beginCustomDomain,
	verifyCustomDomain,
	removeCustomDomain,
} from "./organization-domains";
/** oRPC organizations router: CRUD, provisioning, features and the router assembly. */
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import { withOrg } from "../org-scope";
import {
	getDataResidency,
	setDataResidency,
	listResidencyProviderCatalog,
	publishResidencyProviderVersion,
} from "./organization-residency";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getBillingEntitlement } from "@tedix/db/queries/billing/entitlements";
import {
	getOrganizationById,
	updateOrganization,
} from "@tedix/db/queries/organizations/records";
import { DEFAULT_ORGANIZATION_FEATURES_BY_PLAN } from "@tedix/db/schema/organizations";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { ensurePersonalDescopeTenantMembership } from "./organizations-descope-membership";
import {
	organizationsOs,
	authedOrganizationsOs,
	gatewayUrl,
} from "./organizations-base";
import {
	listInboundClientInventoryContract,
	listMcpAuthorizationsContract,
	listMcpSignInsContract,
	listOrganizationMcpSignInsContract,
	disableMcpAuthorizationContract,
	revokeMcpSignInContract,
	revokeOrganizationMcpSignInContract,
	stageHumanMcpConsentContract,
	getMcpConsentOptionsContract,
	revokeHumanMcpConsentContract,
	revokeMcpInstallationContract,
	resolveCliWorkspaceContract,
} from "./organizations-mcp-authorizations";
import { verifyHumanMcpGrantContract } from "./verify-human-mcp-grant";
import {
	assertDelegatableApiKeyScopes,
	createApiKeyContract,
	deleteApiKeyContract,
	revokeApiKeyContract,
	rotateApiKeyContract,
} from "./organizations-api-keys";
import {
	getExpiringKeysContract,
	listApiKeysContract,
} from "./organizations-api-keys-reads";
import {
	listMineContract,
	listAllMineContract,
	listOsMineContract,
} from "./organizations-mine";
import { getMyOrganizationContract } from "./organizations-bootstrap";
import { leaveMembershipContract } from "./organizations-leave-membership";
import { completeOsOnboardingContract } from "./organizations-os-onboarding";
import {
	cancelOrganizationContract,
	deleteOrganizationContract,
	requireForceDeleteAuthority,
} from "./organizations-lifecycle";
import {
	inventoryOrganizationDeletion,
	purgeOrganizationStorageContract,
} from "./organizations-storage-deletion";
import { syncFromDescopeContract } from "./organizations-descope-sync";
import {
	getSsoStatusContract,
	configureSsoContract,
	generateSsoSetupLinkContract,
} from "./organizations-sso";
import {
	listOrganizations,
	listWidgetQuotaStatus,
	getOrganization,
	getOrganizationBySlugContract,
	getFeaturesContract,
	canCreateAppContract,
	isSlugAvailableContract,
} from "./organization-reads";
import { createOrganizationContract } from "./organization-create";
import { updateOrganizationContract } from "./organization-update";

export const listAutomationInventory =
	authedOrganizationsOs.listAutomationInventory
		.use(AUTHZ.platformAdmin)
		.handler(({ input, context }) =>
			listAutomationInventoryDb(context.db, {
				...input,
				artifactBucket: context.env.SKILL_ARTIFACTS,
			}),
		);

export const repairCmsDomainEntitlementContract =
	authedOrganizationsOs.repairCmsDomainEntitlement
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"The handler requires platform authority before changing another organization's plan feature snapshot.",
				},
				"platform:admin",
			),
		)
		.handler(async ({ input, context }) => {
			if (!isPlatformPrincipal(context))
				throw createError(ErrorCodes.FORBIDDEN, "Platform authority required");

			const { organizationId } = input;
			const [organization, entitlement] = await Promise.all([
				getOrganizationById(context.db, organizationId),
				getBillingEntitlement(context.db, organizationId),
			]);
			if (!organization || !entitlement)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Organization or billing plan not found",
				);
			if (
				entitlement.account.status !== "active" ||
				!DEFAULT_ORGANIZATION_FEATURES_BY_PLAN[entitlement.plan.planKey]
					?.customDomain
			)
				throw createError(
					ErrorCodes.PRECONDITION_FAILED,
					"The active billing plan does not include custom domains",
				);

			// Remove the stale Starter snapshot value instead of pinning `true`.
			// The billing plan then remains authoritative after a later downgrade.
			const repaired = organization.features?.customDomain === false;
			if (repaired) {
				const features = {
					...organization.features,
					os: organization.features?.os === true,
				};
				delete features.customDomain;
				await updateOrganization(context.db, organizationId, { features });
				const { emitAuditEvent, auditActor } = await import("../audit-helpers");
				const actor = auditActor(context);
				await emitAuditEvent(context.db, {
					organizationId,
					actorId: actor.actorId,
					actorType: actor.actorType,
					action: "organization.cms_domain_entitlement_repaired",
					resourceType: "organization",
					resourceId: organizationId,
					metadata: {
						...actor.actorMetadata,
						planKey: entitlement.plan.planKey,
						previousValue: organization.features?.customDomain ?? null,
					},
					ipAddress: context.headers.get("CF-Connecting-IP"),
					userAgent: context.headers.get("User-Agent"),
				});
			}

			return {
				organizationId,
				planKey: entitlement.plan.planKey as "business" | "enterprise",
				customDomain: true as const,
				repaired,
			};
		});

const verifyRetentionArchive = authedOrganizationsOs.verifyRetentionArchive
	.use(AUTHZ.settingsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		if (!getD1RetentionTableSpec(input.table))
			throw createError(ErrorCodes.BAD_REQUEST, "Unsupported retention table");
		const { D1RetentionArchiveStorageError, readD1RetentionArchiveReceipt } =
			await import("../../services/d1-retention-archive-receipts");
		const result = await readD1RetentionArchiveReceipt(
			context.env.TEDI_R2_BUCKET,
			context.organizationId,
			input,
		).catch((error: unknown) => {
			console.error({
				event: "d1.retention.archive_readback_failed",
				exception: safeExceptionTopology(error),
			});
			throw createError(
				error instanceof D1RetentionArchiveStorageError
					? ErrorCodes.SERVICE_UNAVAILABLE
					: ErrorCodes.INTERNAL_SERVER_ERROR,
				"Archive receipt could not be read",
			);
		});
		if (result.receipt === null && result.nextCursor === null)
			throw createError(ErrorCodes.NOT_FOUND, "Archive receipt not found");
		return result;
	});

/**
 * Contract-based router using os.router() pattern
 * This enforces that all procedures match the contract
 *
 * Note: Uses base implementer (organizationsOs) to allow mixed auth:
 * - Most procedures use authedOrganizationsOs (user auth)
 * - syncFromDescope uses service auth
 */
export const organizationsContractRouter = organizationsOs.router({
	verifyRetentionArchive,
	getCustomDomain,
	beginCustomDomain,
	verifyCustomDomain,
	removeCustomDomain,
	getDataResidency,
	setDataResidency,
	listResidencyProviderCatalog,
	publishResidencyProviderVersion,
	listMcpAuthorizations: listMcpAuthorizationsContract,
	listMcpSignIns: listMcpSignInsContract,
	revokeMcpSignIn: revokeMcpSignInContract,
	listOrganizationMcpSignIns: listOrganizationMcpSignInsContract,
	revokeOrganizationMcpSignIn: revokeOrganizationMcpSignInContract,
	listInboundClientInventory: listInboundClientInventoryContract,
	disableMcpAuthorization: disableMcpAuthorizationContract,
	stageMultiOrgMcpConsent: stageHumanMcpConsentContract,
	getMcpConsentOptions: getMcpConsentOptionsContract,
	revokeMultiOrgMcpConsent: revokeHumanMcpConsentContract,
	revokeMcpInstallation: revokeMcpInstallationContract,
	verifyMultiOrgMcpGrant: verifyHumanMcpGrantContract,
	resolveCliWorkspace: resolveCliWorkspaceContract,
	listMine: listMineContract,
	listAllMine: listAllMineContract,
	listOsMine: listOsMineContract,
	leaveMembership: leaveMembershipContract,
	getMyOrganization: getMyOrganizationContract,
	completeOsOnboarding: completeOsOnboardingContract,
	list: listOrganizations,
	listWidgetQuotaStatus,
	listAutomationInventory,
	get: getOrganization,
	getBySlug: getOrganizationBySlugContract,
	isSlugAvailable: isSlugAvailableContract,
	create: createOrganizationContract,
	update: updateOrganizationContract,
	cancel: cancelOrganizationContract,
	delete: deleteOrganizationContract,
	inventoryDeletion: inventoryOrganizationDeletion,
	purgeStorage: purgeOrganizationStorageContract,
	syncFromDescope: syncFromDescopeContract,
	getFeatures: getFeaturesContract,
	repairCmsDomainEntitlement: repairCmsDomainEntitlementContract,
	canCreateApp: canCreateAppContract,
	listApiKeys: listApiKeysContract,
	createApiKey: createApiKeyContract,
	revokeApiKey: revokeApiKeyContract,
	deleteApiKey: deleteApiKeyContract,
	rotateApiKey: rotateApiKeyContract,
	getExpiringKeys: getExpiringKeysContract,
	getSsoStatus: getSsoStatusContract,
	configureSso: configureSsoContract,
	generateSsoSetupLink: generateSsoSetupLinkContract,
});

// =============================================================================
// HELPERS
// =============================================================================

export const __organizationsTest = {
	assertDelegatableApiKeyScopes,
	ensurePersonalDescopeTenantMembership,
	gatewayUrl,
	requireForceDeleteAuthority,
};

// Type export for the contract router
