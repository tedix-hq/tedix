import { JsonValueSchema } from "../schemas/common";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Connections Contract for oRPC
 * Manages OAuth connection providers and user connections via Descope Outbound Apps
 *
 * Auth: User JWT (OS) or API Key with integrations:manage scope
 * All endpoints are org-scoped via JWT context
 */

import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	OrganizationAccountAccessInputSchema,
	OrganizationAccountAccessSchema,
} from "../schemas/connection-account-access";
import {
	ConnectionAccessCheckSchema,
	ConnectionAllowedResourcesSchema,
	ConnectionConsumerGrantsSchema,
	ConnectionInventoryInputSchema,
	ConnectionInventorySchema,
	AuditConnectionProviderSettingsInputSchema,
	AuditConnectionProviderSettingsOutputSchema,
	ConnectionProviderConfigSchema,
	ConnectionProviderSchema,
	CreateProviderFromMcpInputSchema,
	CreateProviderFromMcpOutputSchema,
	RecordProviderRegistrationInputSchema,
	RecordProviderRegistrationOutputSchema,
	SaveExportToDriveInputSchema,
	SaveExportToDriveOutputSchema,
	SelectedConnectionCredentialSchema,
	StoredApiKeySchema,
	StoredCredentialFieldsSchema,
	PoppyConnectionTokenInputSchema,
	PoppyConnectionTokenOutputSchema,
	UncheckedConnectionSchema,
	UserConnectionSchema,
} from "../schemas/connections";
import {
	ResolveToolGatewaySecretInputSchema,
	ResolveToolGatewaySecretResponseSchema,
} from "../schemas/mcp-governance";
import {
	D1MigrationEvidenceInputSchema,
	D1MigrationEvidenceOutputSchema,
} from "../schemas/d1-migration-evidence";
import {
	PlatformCallCostParityInputSchema,
	PlatformCallCostParityOutputSchema,
} from "../schemas/platform-call-cost-parity";
import {
	OrganizationLogRetentionInputSchema,
	OrganizationLogRetentionOutputSchema,
} from "../schemas/organization-log-retention";
import {
	ProviderModelRateReceiptSchema,
	ReadProviderModelRateReceiptInputSchema,
} from "../schemas/provider-model-pricing";
import {
	destructiveAuditReason,
	StatelessDestructiveConfirmationShape,
} from "@tedix/api-contract/schemas/destructive-confirmation";

// =============================================================================
// CONTRACT
// =============================================================================

export const connectionsContract = oc
	.route({ tags: ["connections"], prefix: "/connections" })
	.errors(baseErrors)
	.router({
		getAllowedResources: oc
			.route({
				method: "GET",
				path: "/allowed-resources",
				summary: "Read allowed resources",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(
				z.object({
					id: z.uuid().optional(),
					providerId: z.string().min(1).max(200),
				}),
			)
			.output(
				z.object({
					allowedResources: ConnectionAllowedResourcesSchema.nullable(),
				}),
			),
		setAllowedResources: oc
			.route({
				method: "PUT",
				path: "/allowed-resources",
				summary: "Choose allowed resources",
				mcp: { scope: "mcp:settings.admin" },
			})
			.input(
				z.object({
					id: z.uuid().optional(),
					providerId: z.string().min(1).max(200),
					allowedResources: ConnectionAllowedResourcesSchema.nullable(),
				}),
			)
			.output(
				z.object({
					allowedResources: ConnectionAllowedResourcesSchema.nullable(),
				}),
			),
		getConsumerGrants: oc
			.route({
				method: "GET",
				path: "/consumer-grants",
				summary: "Read connection consumers",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(
				z.object({
					providerId: z.string().min(1).max(200),
					scope: z.enum(["tenant", "user"]).optional(),
					connectionInstanceId: z.uuid().optional(),
				}),
			)
			.output(ConnectionConsumerGrantsSchema),
		setConsumerGrants: oc
			.route({
				method: "PUT",
				path: "/consumer-grants",
				summary: "Choose connection consumers",
				mcp: { scope: "mcp:settings.admin" },
			})
			.input(
				z.object({
					providerId: z.string().min(1).max(200),
					scope: z.enum(["tenant", "user"]).optional(),
					connectionInstanceId: z.uuid().optional(),
					policy: ConnectionConsumerGrantsSchema,
				}),
			)
			.output(z.object({ success: z.literal(true) })),
		createConnectionInstance: oc
			.route({
				method: "POST",
				path: "/instances",
				summary: "Add account",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					appId: z.string().min(1),
					scope: z.enum(["tenant", "user"]).default("user"),
					label: z.string().trim().min(1).max(100),
					/** Pin the owner's current default login instead of adding a new one. */
					adoptDefault: z.boolean().optional(),
					allowedResources: ConnectionAllowedResourcesSchema.optional(),
				}),
			)
			.output(z.object({ id: z.uuid(), appId: z.string(), label: z.string() })),
		renameConnectionInstance: oc
			.route({
				method: "PATCH",
				path: "/instances/{id}",
				summary: "Rename account",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					id: z.uuid(),
					label: z.string().trim().min(1).max(100),
					scope: z.enum(["tenant", "user"]).default("user"),
				}),
			)
			.output(z.object({ success: z.literal(true) })),
		saveExportToDrive: oc
			.route({
				method: "POST",
				path: "/drive-exports",
				summary: "Save an export to your drive",
				description:
					"Save one exported file to the signed-in person's own connected drive, in its top folder. Never uses an organization account.",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(SaveExportToDriveInputSchema)
			.output(SaveExportToDriveOutputSchema),
		setConnectionAccessCheck: oc
			.route({
				method: "PUT",
				path: "/instances/{id}/access-check",
				summary: "Set account access check",
				description:
					"Org admin override of 'check each person's access' on an organization account. null returns the account to its provider default.",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					id: z.uuid(),
					checkEachPersonsAccess: z.boolean().nullable(),
				}),
			)
			.output(ConnectionAccessCheckSchema),
		preparePersonalConnection: oc
			.route({
				method: "POST",
				path: "/instances/prepare",
				summary: "Authorize account handoff",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					appId: z.string().min(1),
					scope: z.enum(["tenant", "user"]).default("user"),
					connectionInstanceId: z.uuid(),
					scopes: z.array(z.string()).optional(),
				}),
			)
			.output(
				z.object({
					externalIdentifier: z.string(),
					userId: z.string(),
					scopes: z.array(z.string()),
				}),
			),
		/**
		 * Stage an OAuth connect before the consent window leaves our origin.
		 * The raw ticket is returned once and never stored; redeeming it is the
		 * only way a consent return completes the connection.
		 */
		stageConnectTicket: oc
			.route({
				method: "POST",
				path: "/connect-tickets",
				summary: "Stage connection ticket",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					appId: z.string().min(1).max(200),
					scope: z.enum(["tenant", "user"]).default("user"),
					connectionInstanceId: z.uuid().optional(),
				}),
			)
			.output(z.object({ ticket: z.string(), expiresAt: z.string() })),
		/**
		 * Complete a staged connect over the signed-in session of the person who
		 * staged it: single use, bound to that person and organization.
		 */
		redeemConnectTicket: oc
			.route({
				method: "POST",
				path: "/connect-tickets/redeem",
				summary: "Redeem connection ticket",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(z.object({ ticket: z.string().min(1).max(200) }))
			.output(
				z.object({
					appId: z.string(),
					scope: z.enum(["tenant", "user"]),
					connectionInstanceId: z.uuid().nullable(),
					/** Whether the provider grant was found and recorded on the named slot. */
					recorded: z.boolean(),
				}),
			),
		bindConnectionInstance: oc
			.route({
				method: "POST",
				path: "/instances/bind",
				summary: "Select account for app",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					appId: z.uuid(),
					providerId: z.string().min(1),
					scope: z.enum(["tenant", "user"]).default("user"),
					connectionInstanceId: z.uuid(),
				}),
			)
			.output(z.object({ success: z.literal(true) })),
		getConnectionsOverview: oc
			.route({
				method: "GET",
				path: "/overview",
				summary: "Get connections overview",
				description:
					"Inspect organization or personal accounts and app references. Use my_accounts for your personal accounts and their usage and agent grants across selected organizations. Filter attention for confirmed missing or expired credentials, or unchecked for restricted or unknown accounts. Unchecked accounts are excluded from attention. Never returns secrets.",
			})
			.input(ConnectionInventoryInputSchema)
			.output(ConnectionInventorySchema),
		listOrganizationAccountAccess: oc
			.route({
				method: "GET",
				path: "/organization-account-access",
				summary: "List organization account access",
				description:
					"Read connected account slots, authorized agent and skill policies, and last observed use in the current organization. Requires connection administration. Returns no credentials.",
				mcp: { scope: "mcp:settings.admin" },
			})
			.input(OrganizationAccountAccessInputSchema)
			.output(OrganizationAccountAccessSchema),
		/**
		 * List available connection providers for the organization
		 * GET /connections/providers
		 */
		listProviders: oc
			.route({
				method: "GET",
				path: "/providers",
				summary: "List connection providers",
				description:
					"List all available OAuth connection providers configured for the organization",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(z.strictObject({}).optional())
			.output(
				z.object({
					data: z.array(ConnectionProviderSchema),
				}),
			),
		setProviderAccountMode: oc
			.route({
				method: "PUT",
				path: "/providers/{appId}/account-mode",
				summary: "Set provider account mode",
				description:
					"Choose whether owners may add one or several accounts for this provider in the organization.",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					appId: z.string().min(1),
					accountMode: z.enum(["single", "multiple"]),
				}),
			)
			.output(
				z.object({
					appId: z.string(),
					accountMode: z.enum(["single", "multiple"]),
				}),
			),

		/**
		 * Audit Descope outbound app settings against Tedix provider metadata and
		 * upstream MCP/OAuth discovery documents.
		 * GET /connections/providers/audit
		 */
		auditProviderSettings: oc
			.route({
				method: "GET",
				path: "/providers/audit",

				summary: "Audit connection provider settings",
				description:
					"Validate Descope outbound app settings against Tedix provider metadata and upstream MCP/OAuth discovery metadata.",
				mcp: { audience: "platform" },
			})
			.input(AuditConnectionProviderSettingsInputSchema)
			.output(AuditConnectionProviderSettingsOutputSchema),

		/**
		 * Record how an existing provider's OAuth client was obtained.
		 * POST /connections/providers/registration
		 */
		recordProviderRegistration: oc
			.route({
				method: "POST",
				path: "/providers/registration",

				summary: "Record a provider's OAuth client registration",
				description:
					"Platform operators record registration provenance, and for Dynamic Client Registration a reason and review date, for a provider provisioned before provenance was recorded. The live Descope app shape must agree; nothing is re-registered.",
				mcp: { audience: "platform" },
			})
			.input(RecordProviderRegistrationInputSchema)
			.output(RecordProviderRegistrationOutputSchema),

		/**
		 * List a user's active connections
		 * GET /connections/me
		 */
		getUserConnections: oc
			.route({
				method: "GET",
				path: "/me",
				summary: "List user connections",
				description:
					"List all active OAuth connections for the authenticated user",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(z.object({}).optional())
			.output(
				z.object({
					data: z.array(UserConnectionSchema),
					unchecked: z.array(UncheckedConnectionSchema).optional(),
				}),
			),

		/**
		 * Initiate an OAuth connection flow
		 * POST /connections/connect
		 * Returns a redirect URL to start the OAuth flow
		 */
		initiateConnection: oc
			.route({
				method: "POST",
				path: "/connect",
				summary: "Initiate OAuth connection",
				description:
					"Start an OAuth connection flow with a provider. Returns a redirect URL.",
			})
			.input(
				z.object({
					/** Descope outbound app ID to connect to */
					appId: z.string().min(1).max(200),
					/** Requested OAuth scopes (space-separated string or array) */
					scopes: z
						.union([
							z.string().max(4096),
							z.array(z.string().min(1).max(512)).max(100),
						])
						.optional(),
					/** Callback URL after OAuth flow completes */
					redirectUri: z.url().optional(),
					/** Who owns the account: the organization (default) or the caller */
					tokenScope: z.enum(["tenant", "user"]).optional(),
				}),
			)
			.output(
				z.object({
					/** URL to redirect the user to for OAuth authorization */
					redirectUrl: z.url(),
					/** State parameter for CSRF protection */
					state: z.string(),
				}),
			),

		/**
		 * Finish an OAuth connection after the provider returned. Only the
		 * person who started it, in the organization they started it in, can
		 * finish it; the grant is stored here and nowhere earlier.
		 */
		settleOutboundOAuth: oc
			.route({
				method: "POST",
				path: "/connect/settle",
				summary: "Finish OAuth connection",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					state: z.string().min(1).max(8192),
					code: z.string().min(1).max(4096).optional(),
					iss: z.string().min(1).max(2048).optional(),
					error: z.string().min(1).max(512).optional(),
				}),
			)
			.output(
				z.object({
					status: z.enum(["success", "error"]),
					provider: z.string(),
					reason: z.string().optional(),
				}),
			),

		/**
		 * Disconnect a user's connection to a provider
		 * DELETE /connections/{appId}
		 */
		disconnectProvider: oc
			.route({
				method: "DELETE",
				path: "/{appId}",
				summary: "Disconnect provider",
				description:
					"Remove either an organization-level or personal OAuth connection to a provider.",
				successStatus: 200,
				mcp: { scope: "mcp:settings.admin" },
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed provider disconnect",
					),
					appId: z.string().min(1),
					/** The exact credential scope to disconnect. */
					tokenScope: z.enum(["tenant", "user"]),
					connectionInstanceId: z.uuid().optional(),
				}),
			)
			.output(
				z.object({
					success: z.literal(true),
					message: z.string(),
				}),
			),

		/**
		 * Fetch a connection token on behalf of a tedi
		 * POST /connections/tedi-token
		 *
		 * Auth: tk_ access key or service token
		 * Uses scope-aware token retrieval from Descope Token Vault.
		 */
		fetchTediToken: oc
			.route({
				method: "POST",
				path: "/tedi-token",

				summary: "Fetch provider token for tedi",
				description:
					"Retrieve an OAuth access token for a connected provider on behalf of a tedi. Supports tenant, user, or hybrid credential resolution from Descope Token Vault.",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					/** Tedi ID requesting the token */
					tediId: z.uuid(),
					delegatedToolUse: z
						.object({ appId: z.uuid(), arguments: JsonValueSchema })
						.strict()
						.optional(),
					connectionInstanceId: z.uuid().optional(),
					/** Descope outbound app ID for the provider */
					providerId: z.string().min(1),
					/** Optional scopes to request */
					scopes: z.array(z.string()).optional(),
					/** Token scope: "tenant" (org-shared, default), "user" (caller/owner personal credential), or "hybrid" (user first, then tenant). */
					scope: z.enum(["tenant", "user", "hybrid"]).default("tenant"),
					/** Hybrid lookup order. Defaults to user-first. */
					preference: z.enum(["user-first", "tenant-first"]).optional(),
					/** Calling user's Descope userId — enables per-user credential resolution */
					userId: z.string().optional(),
				}),
			)
			.output(
				z.object({
					/** OAuth access token */
					accessToken: z.string(),
					/** Token expiration timestamp (unix seconds), if available */
					expiresAt: z.number().optional(),
					/** OAuth scopes granted */
					scopes: z.array(z.string()).optional(),
					selectedCredential: SelectedConnectionCredentialSchema.optional(),
				}),
			),

		fetchPoppyToken: oc
			.route({
				method: "POST",
				path: "/poppy-token",

				summary: "Resolve an explicitly allowed Poppy app connection",
				mcp: { audience: "platform" },
			})
			.input(PoppyConnectionTokenInputSchema)
			.output(PoppyConnectionTokenOutputSchema),

		/**
		 * Fetch a connection token at the org/tenant level — no tedi proxy required.
		 * POST /connections/org-token
		 *
		 * Use when the caller is a human user (or any non-tedi context). This is
		 * the abridged version of fetchTediToken without the owner-personal hop,
		 * so it works even for orgs that haven't created a tedi yet.
		 *
		 * Auth: any standard auth path. Caller's organizationId must match the
		 * input organizationId (or platform-admin override).
		 */
		fetchOrgToken: oc
			.route({
				method: "POST",
				path: "/org-token",

				summary: "Fetch provider token for org/tenant",
				description:
					"Scope-aware credential lookup that doesn't require a tedi. Defaults to tenant-scoped credentials and supports user or hybrid lookup when requested.",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z.object({
					/**
					 * Target organization. Accepts either D1 UUID or Descope tenant id
					 * shape (`org_<slug>`, `personal_<id>`, `T<id>`) — the MCP edge
					 * passes JWT tenant claims verbatim and they're Descope-shaped for
					 * human OAuth users. Server translates either form to the canonical
					 * D1 UUID before resolution.
					 */
					organizationId: z.string().min(1),
					delegatedToolUse: z
						.object({ appId: z.uuid(), arguments: JsonValueSchema })
						.strict()
						.optional(),
					connectionInstanceId: z.uuid().optional(),
					requireExactAccount: z.literal(true).optional(),
					/** Descope outbound app ID for the provider */
					providerId: z.string().min(1),
					/** Optional scopes to request */
					scopes: z.array(z.string()).optional(),
					/** Token scope: "tenant" (org-shared, default), "user" (caller personal credential), or "hybrid" (user first, then tenant). */
					scope: z.enum(["tenant", "user", "hybrid"]).default("tenant"),
					/** Hybrid lookup order. Defaults to user-first. */
					preference: z.enum(["user-first", "tenant-first"]).optional(),
					/** Calling user's Descope userId — enables per-user credential resolution */
					userId: z.string().optional(),
					/**
					 * Optional connection label (e.g. per-project routing hint from
					 * X-Tedix-Connection-Label). When set, the label-scoped credential
					 * (project-specific outbound app such as `promptwatch-{label}`) is
					 * preferred; resolution falls back to the default provider
					 * credential when no labeled credential exists.
					 */
					label: z.string().min(1).max(64).optional(),
				}),
			)
			.output(
				z.object({
					accessToken: z.string(),
					expiresAt: z.number().optional(),
					scopes: z.array(z.string()).optional(),
					selectedCredential: SelectedConnectionCredentialSchema.optional(),
				}),
			),

		/**
		 * Release the organization secret a pinned tool-gateway revision names.
		 * POST /connections/tool-gateway-secret
		 *
		 * The MCP edge resolves the org's `tool-gateway` policy pack through
		 * mcpGovernance/resolveToolGateway, pins its revisionId, then asks for
		 * the credential of exactly that revision — the policy is re-read here
		 * so the reference can never name a secret outside the pinned policy.
		 *
		 * Auth: platform principal, or trusted service binding carrying a
		 * verified MCP tool actor and `connections.read`/`connections.execute`
		 * scope. The forwarded organization must match the target.
		 */
		resolveToolGatewaySecret: oc
			.route({
				method: "POST",
				path: "/tool-gateway-secret",

				summary: "Release the pinned tool gateway credential",
				description:
					"Decrypts the organization secret that the named `tool-gateway` policy revision references. The revision must be an organization-scoped pack owned by the target organization.",
				mcp: { audience: "platform" },
			})
			.input(ResolveToolGatewaySecretInputSchema)
			.output(ResolveToolGatewaySecretResponseSchema),

		readD1MigrationEvidence: oc
			.route({
				method: "POST",
				path: "/d1-migration-evidence",

				summary:
					"Read the migration ledgers and pinned EU archive for an admitted Check",
				mcp: { scope: "connections.execute" },
			})
			.input(D1MigrationEvidenceInputSchema)
			.output(D1MigrationEvidenceOutputSchema),

		readPlatformCallCostParity: oc
			.route({
				method: "POST",
				path: "/platform-call-cost-parity",

				summary:
					"Read platform call-cost retention and billing parity for an admitted Check",
				mcp: { fixedScope: "connections.read", scope: "connections.read" },
			})
			.input(PlatformCallCostParityInputSchema)
			.output(PlatformCallCostParityOutputSchema),

		readOrganizationLogRetention: oc
			.route({
				method: "POST",
				path: "/organization-log-retention",

				summary:
					"Read retention verification for the active organization's log store",
				description:
					"Summarizes one UTC record day in the live store and archived-range index. Optionally verifies all bundles and the EU manifest for one completed UTC checkpoint sealing day against the retained checkpoints. An archive day can differ from the record day. No record or checkpoint bodies are returned.",
				mcp: { fixedScope: "connections.read", scope: "connections.read" },
			})
			.input(OrganizationLogRetentionInputSchema)
			.output(OrganizationLogRetentionOutputSchema),

		readProviderModelRateReceipt: oc
			.route({
				method: "POST",
				path: "/provider-model-rate-receipt",

				summary: "Read one published provider rate for an admitted Check",
				description:
					"Returns an allowlisted immutable version, including its token tier and evidence digest. Historical and superseded versions remain readable by exact ID.",
				mcp: { fixedScope: "connections.read", scope: "connections.read" },
			})
			.input(ReadProviderModelRateReceiptInputSchema)
			.output(ProviderModelRateReceiptSchema),

		/**
		 * List connections available to a tedi
		 * GET /connections/tedi/{tediId}
		 *
		 * Auth: tk_ access key or service token
		 * Lists providers with tenant-scoped connection status
		 */
		getTediConnections: oc
			.route({
				method: "GET",
				path: "/tedi/{tediId}",
				summary: "List tedi connections",
				description:
					"List available OAuth connections for a tedi based on its organization's configured providers and tenant-scoped tokens",
				mcp: { scope: "mcp:settings.read" },
			})
			.input(
				z.object({
					tediId: z.uuid(),
				}),
			)
			.output(
				z.object({
					data: z.array(UserConnectionSchema),
				}),
			),

		/**
		 * Fetch a fresh access token for a connected provider
		 * POST /connections/fetch-token
		 *
		 * Calls Descope's outboundApplication.fetchToken() to retrieve a current
		 * OAuth access token for the specified provider. Descope handles refresh
		 * token rotation automatically.
		 */
		fetchToken: oc
			.route({
				method: "POST",
				path: "/fetch-token",

				summary: "Fetch provider access token",
				description:
					"Retrieve a fresh OAuth access token for a connected provider. Descope handles token refresh automatically.",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					/** Descope outbound app ID for the provider */
					providerId: z.string().min(1),
					/** Optional scopes to request (uses provider defaults if omitted) */
					scopes: z.array(z.string()).optional(),
				}),
			)
			.output(
				z.object({
					/** OAuth access token */
					accessToken: z.string(),
					/** Token expiration timestamp (unix seconds), if available */
					expiresAt: z.number().optional(),
					/** OAuth scopes granted */
					scopes: z.array(z.string()).optional(),
				}),
			),

		/**
		 * Store an API key for a connection provider
		 * POST /connections/store-api-key
		 *
		 * Stores credentials in Descope AIH Token Vault. Use project-specific
		 * outbound app IDs for multiple credentials of the same upstream service.
		 */
		storeApiKey: oc
			.route({
				method: "POST",
				path: "/store-api-key",
				summary: "Store API key for provider",
				description:
					"Store an API key credential for a connection provider that uses key-based authentication instead of OAuth. Credentials are uploaded to Descope AIH Token Vault.",
			})
			.input(
				z
					.object({
						/** Descope outbound app ID for the provider */
						providerId: z.string().min(1),
						/** Opaque API key value to store when the provider has a single field. */
						apiKey: StoredApiKeySchema.optional(),
						/**
						 * Provider-specific field values. The API composes these into the
						 * exact opaque value stored in Descope Token Vault using the
						 * provider credential profile.
						 */
						credentialFields: StoredCredentialFieldsSchema.optional(),
						/** Credential scope: "tenant" (org-shared, default) or "user" (personal) */
						tokenScope: z.enum(["tenant", "user"]).default("tenant").optional(),
					})
					.refine(
						(input) =>
							!!input.apiKey?.trim() ||
							Object.values(input.credentialFields ?? {}).some((value) =>
								value.trim(),
							),
						{
							message: "Either apiKey or credentialFields is required",
							path: ["apiKey"],
						},
					),
			)
			.output(
				z.object({
					success: z.literal(true),
					message: z.string(),
				}),
			),

		/**
		 * Create a new connection provider for the organization
		 * POST /connections/providers
		 */
		createProvider: oc
			.route({
				method: "POST",
				path: "/providers",
				summary: "Create connection provider",
				description:
					"Create a new OAuth or API key connection provider for the organization via Descope Outbound Apps",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(ConnectionProviderConfigSchema)
			.output(
				z.object({
					appId: z.string(),
					name: z.string(),
				}),
			),

		/**
		 * Create a Descope outbound app from an upstream MCP protected resource.
		 * POST /connections/providers/from-mcp
		 */
		createProviderFromMcp: oc
			.route({
				method: "POST",
				path: "/providers/from-mcp",
				summary: "Create connection provider from MCP endpoint",
				description:
					"Discover OAuth protected-resource and authorization-server metadata from an upstream MCP server, derive the DCR registration endpoint, and create a Descope outbound app.",
			})
			.input(CreateProviderFromMcpInputSchema)
			.output(CreateProviderFromMcpOutputSchema),

		/**
		 * Update non-secret Descope outbound app metadata and OAuth scope defaults.
		 * PATCH /connections/providers/{appId}/metadata
		 */
		updateProviderMetadata: oc
			.route({
				method: "PATCH",
				path: "/providers/{appId}/metadata",
				summary: "Update connection provider metadata",
				description:
					"Update display metadata or default OAuth scopes for an existing Descope outbound app without touching OAuth clients, DCR settings, or stored tokens.",
				mcp: { audience: "platform" },
			})
			.input(
				z
					.object({
						/** Descope outbound app ID */
						appId: z.string().min(1),
						/** Human-readable provider name */
						name: z.string().min(1).max(100).optional(),
						/** Provider description */
						description: z.string().max(254).optional(),
						/** Provider logo URL */
						logo: z.url().optional(),
						/** Default OAuth scopes requested by Descope consent */
						defaultScopes: z.array(z.string().min(1)).optional(),
					})
					.refine(
						(input) =>
							input.name !== undefined ||
							input.description !== undefined ||
							input.logo !== undefined ||
							input.defaultScopes !== undefined,
						{
							message:
								"At least one provider field is required: name, description, logo, or defaultScopes",
							path: ["defaultScopes"],
						},
					),
			)
			.output(
				z.object({
					appId: z.string(),
					success: z.literal(true),
				}),
			),

		/**
		 * Delete a connection provider from the organization
		 * DELETE /connections/providers/{appId}
		 */
		deleteProvider: oc
			.route({
				method: "DELETE",
				path: "/providers/{appId}",
				summary: "Delete connection provider",
				description:
					"Remove a connection provider and all associated connections from the organization",
				successStatus: 200,
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed provider deletion",
					),
					appId: z.string().min(1),
				}),
			)
			.output(
				z.object({
					success: z.literal(true),
					message: z.string(),
				}),
			),

		/**
		 * Create a connection provider scoped to a specific tedi
		 * POST /connections/tedi/{tediId}/providers
		 */
		createTediProvider: oc
			.route({
				method: "POST",
				path: "/tedi/{tediId}/providers",
				summary: "Create tedi-scoped connection provider",
				description:
					"Create a new OAuth or API key connection provider scoped to a specific tedi within the organization",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z
					.object({
						tediId: z.uuid(),
					})
					.extend(ConnectionProviderConfigSchema.shape),
			)
			.output(
				z.object({
					appId: z.string(),
					name: z.string(),
				}),
			),

		/**
		 * Store an API key for a tedi-scoped connection provider
		 * POST /connections/tedi/{tediId}/store-api-key
		 */
		storeTediApiKey: oc
			.route({
				method: "POST",
				path: "/tedi/{tediId}/store-api-key",
				summary: "Store API key for tedi provider",
				description:
					"Store a tenant-scoped API key credential for a tedi connection provider in Descope AIH Token Vault. Provider-specific credentialFields are composed with the same opaque-token template as the org/user path.",
				mcp: { scope: "mcp:settings.write" },
			})
			.input(
				z
					.object({
						tediId: z.uuid(),
						/** Descope outbound app ID for the provider */
						providerId: z.string().min(1),
						/** Opaque API key value to store when the provider has a single field. */
						apiKey: StoredApiKeySchema.optional(),
						/**
						 * Provider-specific field values. The API composes these into the
						 * exact opaque value stored in Descope Token Vault using the
						 * provider credential profile.
						 */
						credentialFields: StoredCredentialFieldsSchema.optional(),
					})
					.refine(
						(input) =>
							!!input.apiKey?.trim() ||
							Object.values(input.credentialFields ?? {}).some((value) =>
								value.trim(),
							),
						{
							message: "Either apiKey or credentialFields is required",
							path: ["apiKey"],
						},
					),
			)
			.output(
				z.object({
					success: z.literal(true),
					message: z.string(),
				}),
			),

		/**
		 * Adaptive Connect — get an OAuth authorization URL for a connection
		 * POST /connections/adaptive-connect
		 *
		 * Used when a tool needs an OAuth token that doesn't exist yet or when
		 * additional consent is needed. Returns a URL to redirect the user through
		 * the provider's OAuth flow. Scopes default to connection config but can be
		 * explicitly constrained for least-privilege consent.
		 * Auth: user JWT only (raw token forwarded to Descope as MCP access token).
		 */
		adaptiveConnect: oc
			.route({
				method: "POST",
				path: "/adaptive-connect",
				summary: "Get OAuth connection URL (Adaptive Connect)",
				description:
					"Request an OAuth authorization URL for a connection. Redirect the user to the returned URL to grant access. Scopes are defined in the connection configuration.",
				mcp: {
					tool: "get_adaptive_connection_url",
					renameFrom: "adaptive_connect",
					scope: "mcp:settings.write",
				},
			})
			.input(
				z.object({
					/** Descope outbound app ID */
					appId: z.string().min(1),
					/** Where to redirect after the user grants OAuth consent */
					redirectUrl: z.url(),
					/** Optional Descope tenant ID to associate the token with */
					tenantId: z.string().optional(),
					/** Optional explicit scopes for this consent request */
					scopes: z.array(z.string()).optional(),
				}),
			)
			.output(
				z.object({
					/** OAuth authorization URL — redirect the user here */
					url: z.url(),
				}),
			),

		/**
		 * Disconnect a tedi from a connection provider
		 * DELETE /connections/tedi/{tediId}/{appId}
		 */
		disconnectTediProvider: oc
			.route({
				method: "DELETE",
				path: "/tedi/{tediId}/{appId}",
				summary: "Disconnect tedi from provider",
				description:
					"Remove a tedi's connection to a provider and delete stored tokens or API keys",
				successStatus: 200,
				mcp: { scope: "mcp:settings.admin" },
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed tedi provider disconnect",
					),
					tediId: z.uuid(),
					appId: z.string().min(1),
				}),
			)
			.output(
				z.object({
					success: z.literal(true),
					message: z.string(),
				}),
			),
	});

export type ConnectionsContract = typeof connectionsContract;
