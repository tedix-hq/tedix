/**
 * Connections Zod Schemas
 * Validation schemas for OAuth connection providers and user connections
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";
import { UpstreamHealthSchema } from "./upstream-health";
import { TOOL_OPERATIONAL_RISK_TIER_VALUES } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "../utils/os-output-limits";

/** Identity of the vault selection, never the credential or its secret.
 * An absent instance ID alone does not identify a stable external account.
 * A default API-key reference additionally pins its server-derived revision. */
export const SelectedConnectionCredentialSchema = z.discriminatedUnion(
	"scope",
	[
		z
			.object({
				organizationId: z.string().min(1),
				providerId: z.string().min(1),
				scope: z.literal("tenant"),
				connectionInstanceId: z.uuid().optional(),
				accountRevisionDigest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
			})
			.strict(),
		z
			.object({
				organizationId: z.string().min(1),
				providerId: z.string().min(1),
				scope: z.literal("user"),
				userId: z.string().min(1),
				connectionInstanceId: z.uuid().optional(),
				accountRevisionDigest: z
					.string()
					.regex(/^[0-9a-f]{64}$/)
					.optional(),
			})
			.strict(),
	],
);
export type SelectedConnectionCredential = z.infer<
	typeof SelectedConnectionCredentialSchema
>;

/** Null means whole account; an empty list denies all resources. */
export const ConnectionAllowedResourcesSchema = z
	.array(
		z.discriminatedUnion("resourceType", [
			z
				.object({
					resourceType: z.literal("notion_page"),
					resourceId: z.uuid(),
				})
				.strict(),
			z
				.object({
					resourceType: z.literal("github_repository"),
					resourceId: z
						.string()
						.regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9_.-]{1,100}$/)
						.refine((id) => ![".", ".."].includes(id.split("/")[1]!)),
				})
				.strict(),
		]),
	)
	.max(100)
	.refine(
		(resources) =>
			resources.every(
				(resource) => resource.resourceType === resources[0]?.resourceType,
			),
		"Use one resource type per connection",
	);
export type ConnectionAllowedResources = z.infer<
	typeof ConnectionAllowedResourcesSchema
>;

export const ConnectionConsumerGrantsSchema = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("all") }),
	z.object({
		mode: z.literal("selected"),
		tediIds: z.array(z.uuid()).max(100),
		skills: z
			.array(z.object({ id: z.uuid(), revision: z.number().int().positive() }))
			.max(100),
	}),
]);

export type ConnectionConsumerGrants = z.infer<
	typeof ConnectionConsumerGrantsSchema
>;

const UrlParamSchema = z.object({
	key: z.string(),
	value: z.string(),
});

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

/** Opaque API key value stored in the token vault. */
export const StoredApiKeySchema = z.string().min(1).max(8192);

/** Provider-specific credential field values stored in the token vault. */
export const StoredCredentialFieldsSchema = z
	.record(z.string().min(1).max(100), z.string().max(8192))
	.refine((fields) => Object.keys(fields).length <= 20, {
		message: "At most 20 credential fields are allowed",
	});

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

export const AuditConnectionProviderSettingsInputSchema = z
	.object({
		/** Fetch MCP/OAuth metadata and compare live Descope settings to upstream provider metadata. */
		checkDiscovery: z.boolean().default(true).optional(),
		/** Include providers that are not currently referenced by this org's apps/tools. */
		includeUnreferenced: z.boolean().default(true).optional(),
	})
	.optional();

export const ConnectionProviderAuditIssueSchema = z.object({
	severity: z.enum(["critical", "warning", "info"]),
	code: z.string(),
	appId: z.string(),
	message: z.string(),
	details: z.record(z.string(), JsonValueSchema).optional(),
});

export type ConnectionProviderAuditIssue = z.infer<
	typeof ConnectionProviderAuditIssueSchema
>;

export const ConnectionProviderAuditAppSchema = z.object({
	appId: z.string(),
	name: z.string(),
	appType: z.string().nullable(),
	connectionType: z.enum(["oauth", "api_key"]),
	referencedByOrg: z.boolean(),
	logoKind: z.enum(["data", "url", "missing", "invalid"]),
	tokenScope: z.enum(["tenant", "user"]),
	supportedScopes: z.array(z.enum(["tenant", "user"])),
	recommendedScope: z.enum(["tenant", "user"]),
	settings: z.object({
		registrationMode: z
			.enum(["cimd", "dcr", "pre_registered", "invalid"])
			.nullable()
			.describe(
				"Observed OAuth client registration mode; null for API-key providers.",
			),
		useDcr: z.boolean().nullable(),
		dcrUrl: z.string().nullable(),
		hasClientId: z.boolean(),
		authorizationUrl: z.string().nullable(),
		tokenUrl: z.string().nullable(),
		revocationUrl: z.string().nullable(),
		pkce: z.boolean().nullable(),
		defaultScopes: z.array(z.string()),
		resourceParameter: z.string().nullable(),
		tokenResourceParameter: z.string().nullable(),
		registrationProvenance:
			ConnectionProviderRegistrationProvenanceSchema.nullable(),
		dcrReviewBy: z.string().nullable(),
	}),
	discovery: z
		.object({
			protectedResourceMetadataUrl: z.string().nullable(),
			authorizationServerMetadataUrl: z.string().nullable(),
			resource: z.string().nullable(),
			authorizationServer: z.string().nullable(),
			authorizationUrl: z.string().nullable(),
			tokenUrl: z.string().nullable(),
			revocationUrl: z.string().nullable(),
			dcrUrl: z.string().nullable(),
			clientIdMetadataDocumentSupported: z.boolean(),
			scopesSupported: z.array(z.string()),
			authorizationServerScopesSupported: z.array(z.string()),
			codeChallengeMethodsSupported: z.array(z.string()),
			tokenEndpointAuthMethodsSupported: z.array(z.string()),
			error: z.string().nullable(),
		})
		.nullable(),
	issues: z.array(ConnectionProviderAuditIssueSchema),
});

export const AuditConnectionProviderSettingsOutputSchema = z.object({
	checkedAt: z.string(),
	summary: z.object({
		total: z.number(),
		oauth: z.number(),
		apiKey: z.number(),
		critical: z.number(),
		warning: z.number(),
		info: z.number(),
		ok: z.number(),
	}),
	issues: z.array(ConnectionProviderAuditIssueSchema),
	apps: z.array(ConnectionProviderAuditAppSchema),
});

export type AuditConnectionProviderSettingsInput = z.infer<
	typeof AuditConnectionProviderSettingsInputSchema
>;
export type AuditConnectionProviderSettingsOutput = z.infer<
	typeof AuditConnectionProviderSettingsOutputSchema
>;

/** Credential state is independent of installation, assignment and provider health. */
export const ConnectionAccountStateSchema = z.enum([
	"present",
	"missing",
	"expired",
	"restricted",
	"unknown",
]);
export const ConnectionInventoryInputSchema = z
	.object({
		scope: z
			.enum(["organization", "personal", "my_accounts"])
			.default("organization")
			.describe(
				"Personal shows usage in this organization. My accounts lists your personal accounts with usage and grants in the organizations selected for this connection.",
			),
		q: z.string().max(200).default(""),
		providerId: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Omit to list relevant accounts; provide an ID to inspect a catalog provider explicitly.",
			),
		status: z
			.enum(["all", "attention", "unchecked", "in_use", "unused"])
			.default("all")
			.describe(
				"attention: confirmed missing or expired credentials; unchecked: restricted or unknown accounts whose status could not be checked.",
			),
		limit: z.number().int().min(1).max(100).default(50),
		offset: z.number().int().min(0).default(0),
	})
	.strict();
export const ConnectionReferenceSchema = z.object({
	appId: z.string(),
	appSlug: z.string(),
	/** Human app name for display; the slug stays the stable identifier. */
	appName: z.string().optional(),
	source: z.enum(["app", "tool", "aggregate"]),
	/** Recent calls to this app's upstream MCP server; absent when never called. */
	upstreamHealth: UpstreamHealthSchema.optional(),
});
/** "Check each person's access" on one organization account. */
export const ConnectionAccessCheckSchema = z.object({
	checkEachPersonsAccess: z.boolean(),
	source: z
		.enum(["default", "admin"])
		.describe(
			"default: from the provider kind (on for document stores, off for service accounts); admin: an org admin override",
		),
});
export type ConnectionAccessCheck = z.infer<typeof ConnectionAccessCheckSchema>;
const PersonalAccountUsageSchema = z.enum([
	"referenced",
	"not_used_here",
	"unknown",
]);
export const ConnectionInventoryRowSchema = z.object({
	provider: ConnectionProviderSchema,
	selectedCredential: SelectedConnectionCredentialSchema.optional(),
	connectionInstanceId: z.uuid().optional(),
	instanceLabel: z.string().optional(),
	allowedResources: ConnectionAllowedResourcesSchema.nullable().optional(),
	scope: z.enum(["tenant", "user"]),
	accountState: ConnectionAccountStateSchema,
	accountLabel: z
		.string()
		.nullable()
		.describe(
			"Current credential owner label when known; null does not identify an external provider account.",
		),
	accountEmail: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Provider account address read live from the provider, such as the Gmail address; absent when the provider was not asked or did not say.",
		),
	isDefault: z
		.boolean()
		.optional()
		.describe(
			"True for the unlabeled default sign-in, or the named account that adopted it: apps without a chosen account use it.",
		),
	connection: UserConnectionSchema.nullable().describe(
		"Credential metadata only when a token was observed; null may mean missing, restricted, or unknown, as accountState specifies.",
	),
	references: z.array(ConnectionReferenceSchema),
	/** Direct, same-provider apps that can bind this slot; not proof of a binding. */
	bindingTargets: z.array(ConnectionReferenceSchema).optional(),
	capabilities: z.array(ConnectionCapabilitySchema).default([]),
	toolCapabilities: z.array(ConnectionToolCapabilitySchema).optional(),
	/** False when any referenced tool lacked valid policy metadata or traversal was partial. */
	toolCapabilitiesComplete: z.boolean().optional(),
	referencesComplete: z.boolean(),
	personalUsage: PersonalAccountUsageSchema.optional(),
	organizationUsage: z
		.array(
			z.object({
				organizationId: z.string(),
				organizationSlug: z.string(),
				usage: PersonalAccountUsageSchema,
				providerGrant: ConnectionConsumerGrantsSchema.nullable(),
				accountGrant: ConnectionConsumerGrantsSchema.nullable(),
				resourceConsents: z.array(
					z.object({
						tediId: z.uuid(),
						skillId: z.uuid(),
						skillRevision: z.number().int().positive(),
					}),
				),
				resourceConsentsComplete: z.boolean(),
			}),
		)
		.optional()
		.describe(
			"Stored rules and current resource-consent records. A reference does not guarantee a credential or tool permission.",
		),
	/** Organization accounts only: whether app reads check the reader's own provider access. */
	accessCheck: ConnectionAccessCheckSchema.optional(),
	access: z.literal("not_evaluated"),
	health: z.literal("not_checked"),
});
export const ConnectionInventorySchema = z.object({
	organizationId: z.string(),
	scope: z.enum(["organization", "personal", "my_accounts"]),
	observedAt: z.string(),
	rows: z.array(ConnectionInventoryRowSchema),
	total: z.number().int().nonnegative(),
	hasMore: z.boolean(),
	verificationComplete: z.boolean(),
	referencesComplete: z.boolean(),
	issues: z.array(
		z.object({
			source: z.enum(["credentials", "references"]),
			message: z.string(),
		}),
	),
});
export type ConnectionInventoryInput = z.infer<
	typeof ConnectionInventoryInputSchema
>;
export type ConnectionInventory = z.infer<typeof ConnectionInventorySchema>;
export type ConnectionInventoryRow = z.infer<
	typeof ConnectionInventoryRowSchema
>;

export const ConnectionAccessRequestSchema = z.object({
	organizationId: z.string().min(1),
	providerId: z.string().min(1),
	scope: z.enum(["tenant", "user"]),
	ownerUserId: z.string().min(1),
	connectionInstanceId: z.uuid().optional(),
	tediId: z.uuid(),
	skill: z
		.object({ id: z.uuid(), revision: z.number().int().positive() })
		.optional(),
});
export type ConnectionAccessRequest = z.infer<
	typeof ConnectionAccessRequestSchema
>;

export const DriveSaveProviderSchema = z.enum([
	"google-drive",
	"microsoft-graph-files",
]);
export type DriveSaveProvider = z.infer<typeof DriveSaveProviderSchema>;

/** One exported file, saved by the signed-in person to their own drive. */
export const SaveExportToDriveInputSchema = z.strictObject({
	provider: DriveSaveProviderSchema,
	/** The signed-in person's own account for that provider. */
	connectionInstanceId: z.uuid(),
	fileName: z.string().trim().min(1).max(255),
	mimeType: z
		.string()
		.max(200)
		.regex(/^[\w.+-]+\/[\w.+-]+$/, "Use a plain file type such as text/csv"),
	/** Text as written, or file bytes as base64; either up to the export size limit. */
	content: z.discriminatedUnion("encoding", [
		z.strictObject({
			encoding: z.literal("text"),
			text: z.string().max(OS_OUTPUT_CONTENT_MAX_BYTES),
		}),
		z.strictObject({
			encoding: z.literal("base64"),
			data: z
				.string()
				.max(Math.ceil(OS_OUTPUT_CONTENT_MAX_BYTES / 3) * 4)
				.regex(/^[A-Za-z0-9+/]*={0,2}$/),
		}),
	]),
});
export type SaveExportToDriveInput = z.infer<
	typeof SaveExportToDriveInputSchema
>;

export const SaveExportToDriveOutputSchema = z.object({
	fileId: z.string(),
	name: z.string(),
	/** Where the person can open the saved file. */
	url: z.url(),
});

export const PoppyConnectionTokenInputSchema = z.strictObject({
	organizationId: z.uuid(),
	appId: z.uuid(),
	toolId: z.string().min(1).max(200),
	mcpServerUrl: z.url(),
	mcpToolName: z.string().min(1),
	providerId: z.string().min(1),
	connectionInstanceId: z.uuid().optional(),
	arguments: JsonValueSchema,
});

export const PoppyConnectionTokenOutputSchema = z.object({
	accessToken: z.string(),
	expiresAt: z.number().optional(),
	scopes: z.array(z.string()).optional(),
	selectedCredential: SelectedConnectionCredentialSchema.optional(),
});

/** Stored provider configuration rechecked before a Poppy credential lookup. */
export const PoppyProviderToolConfigSchema = z.object({
	transport: z.literal("mcp"),
	mcpServerUrl: z.url(),
	mcpToolName: z.string().min(1),
	auth: z.object({
		type: z.literal("connection"),
		connectionId: z.string().min(1),
		connectionInstanceId: z.uuid().optional(),
		scope: z.enum(["tenant", "user", "hybrid"]).optional(),
		credentialScope: z.enum(["tenant", "user", "hybrid"]).optional(),
		scopes: z.array(z.string()).optional(),
	}),
});
