import {
	AutomationInventoryInputSchema,
	AutomationInventoryResultSchema,
} from "../schemas/automation-inventory";
import {
	D1RetentionArchiveReadInputSchema,
	D1RetentionArchiveReadResultSchema,
} from "../schemas/d1-retention-archive";
import {
	DeletionInventoryOperationIdSchema,
	DeletionInventoryResultSchema,
	OrganizationStoragePurgeInputSchema,
	OrganizationStoragePurgeResultSchema,
} from "../schemas/deletion-inventory";
import {
	OrganizationDomainSchema,
	OrganizationDomainBeginSchema,
	OrganizationDomainKeySchema,
} from "../schemas/organization-domains";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	DataResidencyPolicySchema,
	DataResidencySettingsSchema,
	GetDataResidencyInputSchema,
	SetDataResidencyInputSchema,
	ResidencyProviderSchema,
} from "../schemas/data-residency";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	createPaginatedResponseSchema,
	PaginationSchema,
	SlugParamSchema,
	SuccessResponseSchema,
} from "../schemas/common";
import {
	CreateOrganizationInputSchema,
	OrganizationListItemSchema,
	OrganizationSchema,
	UpdateOrganizationInputSchema,
} from "../schemas/organization";
import {
	ApiKeyEnvironmentSchema,
	ApiKeySchema,
	ApiKeyStatusSchema,
	CreateApiKeyInputSchema,
} from "../schemas/organization-api-keys";
import { OrganizationFeaturesSchema } from "../schemas/organization-features";
import {
	SsoSetupSuiteSettingsSchema,
	SsoStatusSchema,
} from "../schemas/organization-sso";
import { organizationMcpGrantProcedures } from "@tedix/api-contract/contracts/organizations-mcp-grants";
import { organizationOnboardingProcedures } from "@tedix/api-contract/contracts/organizations-onboarding";
import { organizationMembershipProcedures } from "@tedix/api-contract/contracts/organizations-membership";

/**
 * Organizations contract defining all organization-related endpoints
 */
export const organizationsContract = oc
	.route({ tags: ["organizations"], prefix: "/organizations" })
	.errors(baseErrors)
	.router({
		verifyRetentionArchive: oc
			.route({
				method: "GET",

				description:
					"Read a scheduled retention receipt for the active organization and verify its exact archived object.",
				mcp: { endpointScope: true, scope: "mcp:apps.read" },
			})
			.input(D1RetentionArchiveReadInputSchema)
			.output(D1RetentionArchiveReadResultSchema),
		getCustomDomain: oc
			.route({
				description:
					"Read an organization’s custom domain and verification status.",
				method: "GET",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(z.object({}))
			.output(OrganizationDomainSchema.nullable()),
		beginCustomDomain: oc
			.route({
				description:
					"Start attaching a custom domain to an organization and return its verification requirements.",
				method: "POST",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(OrganizationDomainBeginSchema)
			.output(OrganizationDomainSchema),
		verifyCustomDomain: oc
			.route({
				description:
					"Check the custom domain’s DNS records and update its verification status.",
				method: "POST",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(OrganizationDomainKeySchema)
			.output(OrganizationDomainSchema),
		removeCustomDomain: oc
			.route({
				description: "Detach the custom domain from an organization.",
				method: "DELETE",
				mcp: {
					tool: "remove_organizations_custom_domain",
					scope: "mcp:apps.write",
				},
			})
			.input(OrganizationDomainKeySchema)
			.output(SuccessResponseSchema),
		getDataResidency: oc
			.route({ method: "GET" })
			.route({
				summary: "Read this organization's model data residency setting",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(GetDataResidencyInputSchema)
			.output(DataResidencySettingsSchema),
		setDataResidency: oc
			.route({ method: "PUT" })
			.route({
				summary: "Set this organization's model data residency requirement",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(SetDataResidencyInputSchema)
			.output(DataResidencyPolicySchema),
		listResidencyProviderCatalog: oc
			.route({ method: "GET" })
			.route({
				summary: "List operator-verified residency provider catalog entries",
				mcp: { audience: "platform" },
			})
			.input(z.strictObject({}))
			.output(z.array(ResidencyProviderSchema)),
		publishResidencyProviderVersion: oc
			.route({ method: "POST" })
			.route({
				summary: "Publish an operator-verified residency provider version",
				mcp: { audience: "platform" },
			})
			.input(ResidencyProviderSchema)
			.output(ResidencyProviderSchema),

		...organizationMcpGrantProcedures,
		...organizationOnboardingProcedures,
		...organizationMembershipProcedures,

		/**
		 * List organizations with pagination
		 * GET /organizations
		 */
		list: oc
			.route({
				method: "GET",
				path: "" as `/${string}`,

				summary: "List all organizations (platform admin)",
				description:
					"Internal platform-admin inventory across every organization.",
				mcp: { audience: "platform" },
			})
			.input(PaginationSchema)
			.output(createPaginatedResponseSchema(OrganizationListItemSchema)),

		listAutomationInventory: oc
			.route({
				method: "GET",
				path: "/automation-inventory",

				summary: "Count organization automations (platform admin)",
				description:
					"Read-only keyset page of automation counts. Returns organization IDs and counts only. Factory health uses delivery verdicts. skillSchedules counts all skill schedules, including disabledSchedules. Expired MCP subscriptions are excluded.",
				mcp: { audience: "platform" },
			})
			.input(AutomationInventoryInputSchema)
			.output(AutomationInventoryResultSchema),

		/**
		 * Platform-operator drift view: which organizations set an embedded
		 * widget turn quota. Deliberately returns nothing else from metadata and
		 * no pagination so a background tedi never gets a general inventory.
		 * GET /organizations/widget-quota-status
		 */
		listWidgetQuotaStatus: oc
			.route({
				method: "GET",
				path: "/widget-quota-status",

				summary:
					"Platform operator view of which organizations set an embedded widget turn quota",
				description:
					"Internal platform-operator read of `metadata.tediWidget.turnQuota` for every active organization; null means the organization never set that ceiling.",
				mcp: { audience: "platform" },
			})
			.input(z.object({}).strict())
			.output(
				z.object({
					organizations: z.array(
						z.object({
							id: z.string(),
							slug: z.string(),
							name: z.string(),
							visitorTurnsPerHour: z.number().int().nullable(),
							originTurnsPerHour: z.number().int().nullable(),
						}),
					),
				}),
			),

		/**
		 * Get organization by ID
		 * GET /organizations/{organizationId}
		 */
		get: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{organizationId}",
				summary: "Get organization by ID",
				description: "Get detailed information about a specific organization",
				mcp: { audience: "platform" },
			})
			.input(z.object({ organizationId: z.uuid() }))
			.output(OrganizationSchema),

		/**
		 * Get organization by slug
		 * GET /organizations/slug/{slug}
		 */
		getBySlug: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/slug/{slug}",
				summary: "Get organization by slug",
				description: "Get organization information by its unique slug",
				mcp: { audience: "platform" },
			})
			.input(SlugParamSchema)
			.output(OrganizationSchema),

		/**
		 * Check if slug is available
		 * GET /organizations/slug-check/{slug}
		 */
		isSlugAvailable: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/slug-check/{slug}",
				summary: "Check slug availability",
				description: "Check if an organization slug is available for use",
				mcp: {
					hidden: true,
					retired: true,
					tool: "check_organization_slug_availability",
					renameFrom: "is_organizations_slug_available",
					audience: "platform",
				},
			})
			.input(SlugParamSchema)
			.output(z.object({ available: z.boolean() })),

		/**
		 * Create a new organization
		 * POST /organizations
		 */
		create: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "" as `/${string}`,
				summary: "Create organization",
				description:
					"Create a new organization with a canonical starter billing account.",
				successStatus: 201,
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(CreateOrganizationInputSchema)
			.output(OrganizationSchema),

		/**
		 * Update an organization
		 * PATCH /organizations/{organizationId}
		 */
		update: oc
			.route({
				tags: ["REST"],
				method: "PATCH",
				path: "/{organizationId}",
				summary: "Update organization",
				description: "Update an existing organization",
				mcp: { audience: "platform" },
			})
			.input(
				z
					.object({ organizationId: z.uuid() })
					.extend(UpdateOrganizationInputSchema.shape),
			)
			.output(OrganizationSchema),

		/**
		 * Cancel an organization (phase 1 of two-phase offboarding).
		 * POST /organizations/{organizationId}/cancel
		 *
		 * Stamps `metadata.cancelledAt`.
		 * Auth still works for the org (read-only operations remain available),
		 * but the org is now eligible for hard-delete after the grace period.
		 */
		cancel: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "/{organizationId}/cancel",
				summary: "Cancel organization (phase 1 of offboarding)",
				description:
					"Mark org cancelled — eligible for hard-delete after the grace period (default 14 days). Reversible until delete fires.",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					reason: z.string().max(500).optional(),
				}),
			)
			.output(OrganizationSchema),

		/**
		 * Delete an organization (phase 2 of two-phase offboarding).
		 * DELETE /organizations/{organizationId}
		 *
		 * Retires the D1 organization and its tedis while removing external access.
		 * Customer-owned memory remains recoverable. Requires
		 * either `force: true` (platform-admin escape hatch) OR the org to be
		 * marked cancelled in metadata for at least the grace period.
		 */
		delete: oc
			.route({
				tags: ["REST"],
				method: "DELETE",
				path: "/{organizationId}",
				summary: "Retire organization",
				description:
					"Retire an organization and its tedis without destroying customer-owned memory. External access is removed. Requires org cancelled >= grace period; force=true is restricted to platform-admin principals.",
				successStatus: 200,
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					force: z.boolean().optional().default(false),
				}),
			)
			.output(SuccessResponseSchema),

		// =========================================================================
		// DELETION INVENTORY (Internal)
		// =========================================================================

		inventoryDeletion: oc
			.route({
				method: "POST",
				path: "/{organizationId}/deletion-inventory",

				summary: "Record a read-only organization deletion inventory",
				mcp: {
					tool: "record_organization_deletion_inventory",
					renameFrom: "inventory_organizations_deletion",
					audience: "platform",
				},
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					operationId: DeletionInventoryOperationIdSchema,
				}),
			)
			.output(DeletionInventoryResultSchema),

		purgeStorage: oc
			.route({
				method: "POST",
				path: "/{organizationId}/purge-storage",

				summary: "Permanently fence organization storage and resume cleanup",
				mcp: { audience: "platform" },
			})
			.input(OrganizationStoragePurgeInputSchema)
			.output(OrganizationStoragePurgeResultSchema),

		// =========================================================================
		// FEATURES
		// =========================================================================

		/**
		 * Get organization features
		 * GET /organizations/{organizationId}/features
		 */
		getFeatures: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{organizationId}/features",
				summary: "Get organization features",
				description:
					"Get the effective features for an organization (including tier defaults)",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(z.object({ organizationId: z.uuid() }))
			.output(OrganizationFeaturesSchema),

		/** Repair a stale custom-domain feature snapshot for an eligible plan. */
		repairCmsDomainEntitlement: oc
			.route({
				summary: "Repair CMS custom-domain entitlement",
				description:
					"Platform-only repair when an organization's active billing plan includes custom domains but its stored feature snapshot disables them.",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(z.object({ organizationId: z.uuid() }))
			.output(
				z.object({
					organizationId: z.uuid(),
					planKey: z.enum(["business", "enterprise"]),
					customDomain: z.literal(true),
					repaired: z.boolean(),
				}),
			),

		/**
		 * Check if organization can create a new app
		 * GET /organizations/{organizationId}/can-create-app
		 */
		canCreateApp: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/{organizationId}/can-create-app",
				summary: "Check app creation eligibility",
				description:
					"Check if the organization can create a new app based on limits",
				mcp: {
					tool: "check_app_creation_eligibility",
					renameFrom: "can_create_app",
					audience: "platform",
				},
			})
			.input(z.object({ organizationId: z.uuid() }))
			.output(
				z.object({ allowed: z.boolean(), reason: z.string().optional() }),
			),

		// =========================================================================
		// API KEYS
		// =========================================================================

		/**
		 * List API keys for an organization
		 * GET /organizations/{organizationId}/api-keys
		 */
		listApiKeys: oc
			.route({
				method: "GET",
				path: "/{organizationId}/api-keys",
				summary: "List API keys",
				description: "List all API keys for an organization",
			})
			.input(
				z
					.object({ organizationId: z.uuid() })
					.extend({
						...PaginationSchema.shape,
						status: ApiKeyStatusSchema.optional(),
						environment: ApiKeyEnvironmentSchema.optional(),
					})
					.strict(),
			)
			.output(createPaginatedResponseSchema(ApiKeySchema)),

		/**
		 * Create a new API key
		 * POST /organizations/{organizationId}/api-keys
		 */
		createApiKey: oc
			.route({
				method: "POST",
				path: "/{organizationId}/api-keys",
				summary: "Create API key",
				description:
					"Create a new API key (returns raw key ONCE - must be saved by user)",
				successStatus: 201,
			})
			.input(CreateApiKeyInputSchema.extend({ organizationId: z.uuid() }))
			.output(
				z.object({
					rawKey: z.string(),
					apiKey: ApiKeySchema,
				}),
			),

		/**
		 * Revoke an API key
		 * POST /organizations/{organizationId}/api-keys/{keyId}/revoke
		 */
		revokeApiKey: oc
			.route({
				method: "POST",
				path: "/{organizationId}/api-keys/{keyId}/revoke",
				summary: "Revoke API key",
				description: "Revoke an API key (soft delete with audit trail)",
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					keyId: z.uuid(),
					reason: z.string().max(500).optional(),
				}),
			)
			.output(ApiKeySchema),

		/**
		 * Delete an API key (hard delete)
		 * DELETE /organizations/{organizationId}/api-keys/{keyId}
		 */
		deleteApiKey: oc
			.route({
				method: "DELETE",
				path: "/{organizationId}/api-keys/{keyId}",
				summary: "Delete API key",
				description:
					"Permanently delete an API key (requires owner role, use revoke instead)",
				successStatus: 200,
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					keyId: z.uuid(),
				}),
			)
			.output(SuccessResponseSchema),

		/**
		 * Rotate an API key
		 * POST /organizations/{organizationId}/api-keys/{keyId}/rotate
		 *
		 * Generates a new key, preserves the old key for a 24-hour grace period.
		 * Returns the new raw key (show once).
		 */
		rotateApiKey: oc
			.route({
				method: "POST",
				path: "/{organizationId}/api-keys/{keyId}/rotate",
				summary: "Rotate API key",
				description:
					"Generate a new API key. The old key remains valid for 24 hours during the grace period.",
				mcp: { hidden: true, retired: true },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					keyId: z.uuid(),
				}),
			)
			.output(
				z.object({
					rawKey: z.string(),
					apiKey: ApiKeySchema,
				}),
			),

		// =========================================================================
		// SSO (DESCOPE S4)
		// =========================================================================

		/**
		 * Get SSO status for an organization
		 * GET /organizations/{organizationId}/sso
		 *
		 * Reads the org's Descope tenant settings and surfaces whether S4 is
		 * enabled, what auth type the customer has wired up, and which S4
		 * features are disabled.
		 */
		getSsoStatus: oc
			.route({
				method: "GET",
				path: "/{organizationId}/sso",
				summary: "Get SSO status",
				description:
					"Read SSO Setup Suite (S4) state and connection type for an organization's Descope tenant",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(z.object({ organizationId: z.uuid() }))
			.output(SsoStatusSchema),

		/**
		 * Configure SSO Setup Suite (S4) for an organization
		 * PATCH /organizations/{organizationId}/sso
		 *
		 * Enables/disables S4 self-service portal access on the customer's
		 * Descope tenant and optionally sets which features are exposed
		 * (saml/oidc/scim/ssoDomains/groupMapping).
		 */
		configureSso: oc
			.route({
				method: "PATCH",
				path: "/{organizationId}/sso",
				summary: "Configure SSO",
				description:
					"Enable/disable SSO Setup Suite (S4) and adjust disabled features for an organization",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					settings: SsoSetupSuiteSettingsSchema,
				}),
			)
			.output(SsoStatusSchema),

		/**
		 * Generate a self-service S4 setup link
		 * POST /organizations/{organizationId}/sso/setup-link
		 *
		 * Returns a one-time link the customer's IT admin uses to configure
		 * their IdP (SAML/OIDC) via Descope's hosted S4 portal. The link
		 * is scoped to the org's Descope tenant and expires after
		 * `expireDuration` seconds (default 1h).
		 */
		generateSsoSetupLink: oc
			.route({
				method: "POST",
				path: "/{organizationId}/sso/setup-link",
				summary: "Generate SSO setup link",
				description:
					"Issue a self-service S4 portal URL for the customer's IT admin to configure SAML/OIDC",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					expireDuration: z.number().positive().optional().default(3600),
					email: z.string().email().optional(),
				}),
			)
			.output(z.object({ url: z.string().url() })),

		/**
		 * Get API keys approaching expiry or overdue for rotation
		 * GET /organizations/{organizationId}/api-keys/expiring
		 */
		getExpiringKeys: oc
			.route({
				method: "GET",
				path: "/{organizationId}/api-keys/expiring",
				summary: "Get expiring API keys",
				description:
					"List API keys approaching expiry (within N days) or overdue for rotation",
				mcp: { hidden: true, retired: true },
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					withinDays: z.number().positive().optional().default(7),
				}),
			)
			.output(
				z.object({
					data: z.array(
						ApiKeySchema.extend({
							warningType: z.enum(["expiring", "rotation_overdue"]),
						}),
					),
				}),
			),
	});

export type OrganizationsContract = typeof organizationsContract;
