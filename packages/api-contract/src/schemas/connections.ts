/**
 * Connections Zod Schemas
 * Connection providers, their credential profiles and user connections.
 */

import * as z from "zod";
import { TOOL_OPERATIONAL_RISK_TIER_VALUES } from "@tedix/api-contract/schemas/tool-policy-metadata";

export const ConnectionCredentialFieldSchema = z.object({
	name: z.string().min(1),
	label: z.string().min(1),
	type: z.enum(["text", "password"]).default("password"),
	required: z.boolean().default(true),
	placeholder: z.string().optional(),
	helpText: z.string().optional(),
	defaultValue: z.string().optional(),
});

export type ConnectionCredentialField = z.infer<
	typeof ConnectionCredentialFieldSchema
>;

export const ConnectionCredentialScopeGroupSchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	description: z.string().optional(),
	scopes: z.array(z.string()),
});

export const ConnectionCapabilitySchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	description: z.string().optional(),
	requiredScopes: z.array(z.string()),
	state: z.enum([
		"connected",
		"not_configured",
		"needs_reauth",
		"not_supported",
	]),
	setupUrl: z.string().regex(/^\/(?!\/)/),
	/** False when credential inspection failed; state is not proof of absence. */
	verified: z.boolean(),
});
export type ConnectionCapability = z.infer<typeof ConnectionCapabilitySchema>;

export const ConnectionToolCapabilitySchema = z.object({
	id: z.string().min(1),
	label: z.string().min(1),
	riskTier: z.enum(TOOL_OPERATIONAL_RISK_TIER_VALUES),
});
export type ConnectionToolCapability = z.infer<
	typeof ConnectionToolCapabilitySchema
>;

export const ConnectionCredentialProfileSchema = z.object({
	/**
	 * Fields an operator UI should collect before uploading an API-key credential
	 * to Descope Token Vault. The API composes these fields into the final opaque
	 * token using `tokenTemplate`.
	 */
	inputFields: z.array(ConnectionCredentialFieldSchema).optional(),
	/**
	 * Template for the opaque value stored in Descope Token Vault.
	 * Example: "{projectId}:{managementKey}" for Descope management auth.
	 */
	tokenTemplate: z.string().optional(),
	/** Header used by generated REST tools unless overridden at tool level. */
	authHeader: z.string().optional(),
	/** Header value template used by generated REST tools. */
	authTemplate: z.string().optional(),
	/** Optional transform applied before inserting the token into authTemplate. */
	authEncoding: z.enum(["base64"]).optional(),
	/** Operator-facing hint shown in connection UIs. */
	helpText: z.string().optional(),
	/** OAuth scope groups used for reconnect prompts and capability checks. */
	scopeGroups: z.array(ConnectionCredentialScopeGroupSchema).optional(),
	/** Default scopes to request when provisioning OAuth outbound apps. */
	defaultScopes: z.array(z.string()).optional(),
});

export type ConnectionCredentialProfile = z.infer<
	typeof ConnectionCredentialProfileSchema
>;

// =============================================================================
// CONNECTION PROVIDER SCHEMAS
// =============================================================================

export const ConnectionProviderSchema = z.object({
	/** Descope outbound app ID */
	appId: z.string(),
	/** Display name (e.g. "GitHub", "Slack", "Google Drive") */
	name: z.string(),
	/** Provider description */
	description: z.string().nullable(),
	/** Whether the provider is enabled for this org */
	enabled: z.boolean(),
	/** OAuth scopes available for this provider */
	availableScopes: z.array(z.string()),
	/** Logo URL for the provider */
	logoUrl: z.string().nullable(),
	/** Connection type: oauth (redirect flow) or api_key (Descope flow with input form) */
	connectionType: z.enum(["oauth", "api_key"]),
	/** OAuth client registration path. CIMD uses Tedix's native callback; other OAuth stays Descope-managed. */
	registrationMode: z
		.enum(["cimd", "dcr", "pre_registered", "invalid"])
		.nullable()
		.describe(
			"Null for API-key providers; OAuth mode selects the native CIMD callback or the Descope-managed compatibility path.",
		),
	/** Token scope: "tenant" (org-shared) or "user" (per-user personal credential) */
	tokenScope: z.enum(["tenant", "user"]),
	/** Which credential scopes this provider supports */
	supportedScopes: z.array(z.enum(["tenant", "user"])),
	/** Default scope for new connections */
	recommendedScope: z.enum(["tenant", "user"]),
	/** Organization policy applied when adding accounts for this provider. */
	accountMode: z.enum(["single", "multiple"]),
	/** Account modes supported by the provider's current sign-in mechanism. */
	availableAccountModes: z.array(z.enum(["single", "multiple"])),
	/** Provider-specific API-key input shape, auth injection defaults, and OAuth scope groups. */
	credentialProfile: ConnectionCredentialProfileSchema.nullable().optional(),
	/**
	 * Whether any app in the current org references this provider — either via
	 * `app.metadata.mcpConfig.connectionProviderId` (catalog fork default) or via
	 * a tool's `config.auth.connectionId`. Lets an operator UI surface the small
	 * set of providers the org actually uses ahead of the full project-wide list.
	 */
	referencedByOrg: z.boolean().default(false),
	/** True for a custom provider this organization created; only these can be edited or deleted here. */
	ownedByOrg: z.boolean().optional(),
	/**
	 * The MCP server this provider signs in to. Owners and admins see it, for
	 * providers their organization created or uses.
	 */
	mcpServerUrl: z.string().optional(),
});

export type ConnectionProvider = z.infer<typeof ConnectionProviderSchema>;

export const UserConnectionSchema = z.object({
	/** Descope outbound app ID */
	appId: z.string(),
	/** Provider display name */
	providerName: z.string(),
	/** Connection status */
	status: z.enum(["connected", "expired", "revoked", "reconnect_needed"]),
	/** When the connection was established (unix seconds) */
	connectedAt: z.number().nullable(),
	/** Token expiration (unix seconds), if known */
	tokenExpiresAt: z.number().nullable(),
	/** Granted OAuth scopes */
	scopes: z.array(z.string()),
	/** Credential scope: "tenant" (org-shared) or "user" (personal) */
	tokenScope: z.enum(["tenant", "user"]),
	/** Descope userId of who established this connection */
	connectedByUserId: z.string().nullable().optional(),
	/** Email of who established this connection */
	connectedByEmail: z.string().nullable().optional(),
});

export type UserConnection = z.infer<typeof UserConnectionSchema>;

/** An app whose credential check failed: its state is unknown, not absent. */
export const UncheckedConnectionSchema = z.object({
	appId: z.string(),
	providerName: z.string(),
	tokenScope: z.enum(["tenant", "user"]),
});

export type UncheckedConnection = z.infer<typeof UncheckedConnectionSchema>;
