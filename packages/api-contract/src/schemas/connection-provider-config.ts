/**
 * Connection provider configuration: OAuth client registration, provider
 * settings and provisioning a provider from an MCP server.
 */

import * as z from "zod";
import { ConnectionCredentialProfileSchema } from "./connections";

const UrlParamSchema = z.object({
	key: z.string(),
	value: z.string(),
});

/**
 * MCP 2026-07-28 deprecates Dynamic Client Registration in favor of client ID
 * metadata documents. Tedix registers an upstream OAuth client dynamically
 * only with a recorded reason and a review date at most a year out.
 */
export const ConnectionProviderDcrExceptionSchema = z.strictObject({
	justification: z
		.string()
		.trim()
		.min(20)
		.max(500)
		.describe(
			"Why this provider needs Dynamic Client Registration, e.g. the upstream offers no client ID metadata document support.",
		),
	reviewBy: z.iso
		.date()
		.describe("Date (YYYY-MM-DD) by which the exception must be reviewed."),
});
export type ConnectionProviderDcrException = z.infer<
	typeof ConnectionProviderDcrExceptionSchema
>;
export const ConnectionProviderRegistrationProvenanceSchema = z.enum([
	"cimd",
	"dcr_managed",
	"dcr_direct",
	"pre_registered",
]);

/**
 * Record how an existing provider's upstream OAuth client was obtained, for
 * providers provisioned before provenance was recorded. A DCR provenance
 * needs an exception; the observed Descope app shape must agree.
 */
export const RecordProviderRegistrationInputSchema = z.strictObject({
	appId: z.string().min(1).max(200),
	provenance: ConnectionProviderRegistrationProvenanceSchema,
	dcrException: ConnectionProviderDcrExceptionSchema.optional(),
});
export const RecordProviderRegistrationOutputSchema = z.strictObject({
	appId: z.string(),
	providerId: z.string(),
	provenance: ConnectionProviderRegistrationProvenanceSchema,
	dcrReviewBy: z.string().nullable(),
});

/** The stored exception: what was asked, by whom and when. */
export type ConnectionProviderDcrExceptionRecord =
	ConnectionProviderDcrException & {
		recordedAt: string;
		recordedBy: string | null;
	};

export const ConnectionProviderConfigSchema = z.object({
	/** Optional custom ID — set during creation only, immutable after */
	id: z.string().min(1).max(100).optional(),
	name: z.string().min(1).max(100),
	description: z.string().max(254).optional(),
	logo: z.url().optional(),
	type: z.enum(["oauth", "api_key"]),
	clientId: z.string().optional(),
	clientSecret: z.string().optional(),
	authorizationUrl: z.url().optional(),
	/** Additional query params appended to the authorization request */
	authorizationUrlParams: z.array(UrlParamSchema).optional(),
	tokenUrl: z.url().optional(),
	/** Additional query params appended to the token exchange request */
	tokenUrlParams: z.array(UrlParamSchema).optional(),
	/** OAuth token revocation endpoint */
	revocationUrl: z.url().optional(),
	discoveryUrl: z.url().optional(),
	pkce: z.boolean().optional(),
	defaultScopes: z.array(z.string()).optional(),
	/** Default redirect URL after successful OAuth flow */
	defaultRedirectUrl: z.url().optional(),
	/** Domain to use for OAuth callbacks (defaults to project domain) */
	callbackDomain: z.string().optional(),
	/** OAuth access type — "offline" requests a refresh token */
	accessType: z.enum(["offline", "online"]).optional(),
	/** OAuth prompt parameters */
	prompt: z
		.array(z.enum(["none", "login", "consent", "select_account"]))
		.optional(),
	/** Enable Dynamic Client Registration (DCR) — provider auto-registers Descope as an OAuth client */
	useDcr: z.boolean().optional(),
	/** DCR registration endpoint URL (required when useDcr is true) */
	dcrUrl: z.url().optional(),
	/** Required when useDcr is true. */
	dcrException: ConnectionProviderDcrExceptionSchema.optional(),
	/** Tedix-side credential shape and scope metadata for this provider. */
	credentialProfile: ConnectionCredentialProfileSchema.optional(),
});

export type ConnectionProviderConfig = z.infer<
	typeof ConnectionProviderConfigSchema
>;

export const CreateProviderFromMcpInputSchema = z.object({
	/** Optional stable Descope outbound app ID. Defaults to the catalog app slug when a catalog app is used. */
	id: z.string().min(1).max(100).optional(),
	/**
	 * Base Tedix provider template to copy credential profile, supported token
	 * scopes, and recommended token scope from when provisioning a project-specific
	 * outbound app id. Example: id="promptwatch-tedix",
	 * baseProviderId="promptwatch-api-key".
	 */
	baseProviderId: z.string().min(1).max(100).optional(),
	/** Catalog app UUID to derive name/logo/endpoint from. */
	catalogAppId: z.string().uuid().optional(),
	/** Catalog app slug to derive name/logo/endpoint from. */
	catalogAppSlug: z.string().min(1).max(100).optional(),
	/** Upstream MCP server URL. Optional when catalogAppId or catalogAppSlug is provided. */
	mcpEndpointUrl: z.string().url().optional(),
	name: z.string().min(1).max(100).optional(),
	description: z.string().max(500).optional(),
	logo: z.string().url().optional(),
	/** Provider kind to create. Auto uses catalog authTypes when available, otherwise OAuth metadata discovery. */
	connectionType: z
		.enum(["auto", "oauth", "api_key"])
		.default("auto")
		.optional(),
	/** Requested default scopes. If omitted, uses the protected resource's scopes_supported. */
	defaultScopes: z.array(z.string()).optional(),
	/**
	 * Required provider scopes for generated tool calls. For OAuth providers this
	 * also seeds defaultScopes unless defaultScopes is set explicitly.
	 */
	connectionScopes: z.array(z.string()).optional(),
	/** Recommended Token Vault scope for generated app/tool metadata. */
	connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
	/** Include RFC 8707 resource parameter in auth/token requests. Defaults to true for MCP protected resources. */
	includeResourceParameter: z.boolean().default(true).optional(),
	/** Update an existing outbound app with the same id instead of failing. Defaults to true for catalog provisioning. */
	upsertExisting: z.boolean().default(true).optional(),
	/**
	 * Existing static OAuth clients are preserved by default so stored client
	 * secrets/tokens are not rotated accidentally. Use migrate_to_dcr only for
	 * an intentional operator-led migration to Descope-managed DCR. Use
	 * re_register_static to replace a broken DCR client with a Tedix-registered
	 * static client whose redirect URI exactly matches the custom auth domain.
	 */
	staticOAuthClientPolicy: z
		.enum(["preserve", "migrate_to_dcr", "re_register_static"])
		.default("preserve")
		.optional(),
	/**
	 * Required when the upstream offers no client ID metadata document support
	 * and Tedix would register a new OAuth client dynamically (including
	 * re_register_static and migrate_to_dcr).
	 */
	dcrException: ConnectionProviderDcrExceptionSchema.optional(),
	/** Resolve metadata and return the Descope payload without creating the outbound app. */
	dryRun: z.boolean().default(false).optional(),
});

export type CreateProviderFromMcpInput = z.infer<
	typeof CreateProviderFromMcpInputSchema
>;

export const McpConnectionDiscoverySchema = z.object({
	mcpEndpointUrl: z.string().url(),
	// Null when the server publishes no RFC 9728 protected-resource metadata and
	// discovery fell back to RFC 8414 authorization-server metadata directly.
	protectedResourceMetadataUrl: z.string().url().nullable(),
	resource: z.string().url(),
	authorizationServer: z.string().url(),
	authorizationServerMetadataUrl: z.string().url(),
	authorizationUrl: z.string().url(),
	tokenUrl: z.string().url(),
	revocationUrl: z.string().url().nullable(),
	registrationMode: z.enum(["cimd", "dcr"]),
	clientIdMetadataDocumentSupported: z.boolean(),
	dcrUrl: z
		.string()
		.url()
		.nullable()
		.describe(
			"Null for CIMD clients because their HTTPS client_id replaces per-issuer Dynamic Client Registration; required only for the measured DCR compatibility mode.",
		),
	scopesSupported: z.array(z.string()),
	authorizationServerScopesSupported: z.array(z.string()),
	codeChallengeMethodsSupported: z.array(z.string()),
	tokenEndpointAuthMethodsSupported: z.array(z.string()),
	// RFC 9207: AS metadata `authorization_response_iss_parameter_supported`.
	authorizationResponseIssParameterSupported: z.boolean(),
});

export const CreateProviderFromMcpOutputSchema = z.object({
	dryRun: z.boolean(),
	created: z.boolean(),
	status: z.enum(["dry_run", "created", "updated"]),
	appId: z.string(),
	name: z.string(),
	config: ConnectionProviderConfigSchema,
	provisioning: z.object({
		/** Descope outbound app ID to write into app metadata/tool auth config. */
		connectionProviderId: z.string(),
		/** Base Tedix provider template used for credential profile and scope defaults. */
		baseProviderId: z.string().nullable(),
		connectionType: z.enum(["oauth", "api_key"]),
		supportedScopes: z.array(z.enum(["tenant", "user"])),
		recommendedScope: z.enum(["tenant", "user"]),
		/** Concrete Token Vault scope recommended for this catalog app. */
		connectionScope: z.enum(["tenant", "user", "hybrid"]),
		/** Required OAuth/API scopes to copy into generated tool auth config. */
		connectionScopes: z.array(z.string()).optional(),
		credentialProfile: ConnectionCredentialProfileSchema.nullable().optional(),
		mcpConfig: z.object({
			connectionProviderId: z.string(),
			connectionScope: z.enum(["tenant", "user", "hybrid"]),
			connectionScopes: z.array(z.string()).optional(),
		}),
	}),
	discovery: McpConnectionDiscoverySchema.nullable(),
	warnings: z.array(z.string()),
});

export type CreateProviderFromMcpOutput = z.infer<
	typeof CreateProviderFromMcpOutputSchema
>;
