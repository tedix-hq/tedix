import * as z from "zod";

const SelectedTenantIdsSchema = z
	.array(z.string().min(1).max(256))
	.min(1)
	.max(10)
	.refine((ids) => new Set(ids).size === ids.length);

const SelectedScopesSchema = z
	.array(z.string().min(1).max(200))
	.min(1)
	.max(100)
	.refine((scopes) => new Set(scopes).size === scopes.length);

const SelectedToolsSchema = z
	.array(z.string().min(1).max(256))
	.min(1)
	.max(200)
	.refine((tools) => new Set(tools).size === tools.length);

/** Browser decision for one configured MCP resource. clientId may be a Descope app ID until verified. */
export const StageHumanMcpConsentInputSchema = z.strictObject({
	resourceUrl: z.url().max(2048),
	clientId: z.string().min(1).max(2048),
	selectedTenantIds: SelectedTenantIdsSchema,
	approvedScopes: SelectedScopesSchema,
	selectedTools: SelectedToolsSchema.nullable().optional(),
});

export type StageHumanMcpConsentInput = z.infer<
	typeof StageHumanMcpConsentInputSchema
>;

export const RevokeHumanMcpConsentInputSchema = z.strictObject({
	resourceUrl: z.url().max(2048),
	clientId: z.string().min(1).max(2048),
});

export const HumanMcpConsentOptionsSchema = z.strictObject({
	supportedScopes: z.array(z.string()),
	existingScopes: z.array(z.string()),
	selectedTenantIds: z.array(z.string()),
	selectionRevoked: z.literal(true).optional(),
});

export const HumanMcpConsentRevisionSchema = z.strictObject({
	revision: z.uuid(),
});

export const RevokeMcpInstallationInputSchema = z.strictObject({
	resourceUrl: z.url().max(2048),
	accessToken: z.string().min(1).max(32768),
	refreshToken: z.string().min(1).max(32768),
	clientSecret: z.string().max(4096).optional(),
});

const McpAccessTokenDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const RevokeMcpInstallationResultSchema = z.union([
	z.strictObject({ revoked: z.literal(true), consentRevision: z.uuid() }),
	z.strictObject({
		revoked: z.literal(true),
		accessTokenDigest: McpAccessTokenDigestSchema,
	}),
]);

const VerifyHumanMcpGrantTokenFields = {
	descopeUserId: z.string().min(1).max(256),
	mcpServerId: z.string().min(1).max(256),
	clientId: z.string().min(1).max(2048),
	consentId: z.string().min(1).max(256),
	tokenScopes: SelectedScopesSchema,
	supportsConsentScopeCeiling: z.literal(true).optional(),
	/**
	 * The organization the request explicitly routes to (organization ID,
	 * tenant ID or gateway slug). Narrows only which memberships are loaded;
	 * the signed selection and consent revision are still checked in full.
	 */
	targetOrganization: z.string().min(1).max(256).optional(),
};

/** A token that carries the consent page's signed selection and revision. */
export const VerifySignedHumanMcpGrantInputSchema = z.strictObject({
	...VerifyHumanMcpGrantTokenFields,
	selectedTenantIds: SelectedTenantIdsSchema,
	consentRevision: z.uuid(),
});

export type VerifySignedHumanMcpGrantInput = z.infer<
	typeof VerifySignedHumanMcpGrantInputSchema
>;

/**
 * A request from the trusted MCP edge to recheck a human OAuth grant.
 *
 * When a person signs an agent in again and their existing provider consent
 * already covers the requested scopes, the provider skips the consent screen
 * and issues a token without a Tedix selection or revision. The edge then asks
 * to judge the token against the person's newest live grant for that exact
 * client, with the same checks as a signed token.
 */
export const VerifyHumanMcpGrantInputSchema = z.union([
	VerifySignedHumanMcpGrantInputSchema,
	z.strictObject({
		...VerifyHumanMcpGrantTokenFields,
		inheritExistingGrant: z.literal(true),
		// Optional during the Worker rollout, while the previous edge is live.
		accessTokenDigest: McpAccessTokenDigestSchema.optional(),
	}),
]);

export type VerifyHumanMcpGrantInput = z.infer<
	typeof VerifyHumanMcpGrantInputSchema
>;

/**
 * A client ID metadata document URL: https, a path, no credentials, query or
 * fragment. Anything else is an opaque (dynamically registered) client ID.
 */
export function isClientIdMetadataDocumentUrl(clientId: string): boolean {
	if (!URL.canParse(clientId)) return false;
	const url = new URL(clientId);
	return (
		url.protocol === "https:" &&
		url.pathname !== "/" &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash &&
		!clientId.includes("#") &&
		url.href === clientId
	);
}

/**
 * Organization admission policy for inbound human OAuth clients. Audit mode
 * records allowlist misses; enforce mode admits only listed clients. Dynamic
 * (opaque) clients need an unexpired exception for scopes beyond read-only,
 * including without a policy or in audit mode. Entries match the exact MCP
 * server and canonical client ID; opaque IDs always require an expiry.
 */
export const McpInboundClientPolicySchema = z.strictObject({
	mode: z.enum(["audit", "enforce"]),
	entries: z
		.array(
			z
				.strictObject({
					mcpServerId: z.string().min(1).max(256),
					clientId: z.string().min(1).max(2048),
					expiresAt: z.iso.datetime().optional(),
					note: z.string().max(500).optional(),
				})
				.refine(
					(entry) =>
						entry.expiresAt !== undefined ||
						isClientIdMetadataDocumentUrl(entry.clientId),
					"A client ID that is not a metadata document URL needs an expiry",
				),
		)
		.max(200),
});
export type McpInboundClientPolicy = z.infer<
	typeof McpInboundClientPolicySchema
>;

export const ListInboundClientInventoryInputSchema = z.strictObject({
	organizationId: z.string().min(1).max(128),
});

/**
 * One OAuth client seen for an organization: from active Connect grants that
 * select it and from recorded inbound policy decisions. Carries no person.
 */
export const InboundClientInventoryItemSchema = z.strictObject({
	mcpServerId: z.string(),
	/** The MCP server's app slug when it resolves to exactly one app. */
	serverSlug: z.string().nullable(),
	clientId: z.string(),
	clientName: z.string().nullable(),
	clientKind: z.enum(["cimd", "opaque"]),
	/** People holding an active Connect grant that selects this organization. */
	connectedPeople: z.number().int().nonnegative(),
	lastGrantedAt: z.string().nullable(),
	lastAttempt: z
		.strictObject({
			stage: z.enum(["consent", "grant"]),
			mode: z.enum(["none", "audit", "enforce", "invalid"]),
			allowed: z.boolean(),
			at: z.string(),
			attempts: z.number().int().nonnegative(),
			denied: z.number().int().nonnegative(),
		})
		.nullable(),
	/** Judged against the policy stored now. */
	listed: z.boolean(),
	allowedNow: z.boolean(),
});

export const ListInboundClientInventoryResultSchema = z.strictObject({
	/** Null when no policy is stored or the stored one does not parse. */
	policy: McpInboundClientPolicySchema.nullable(),
	policyInvalid: z.boolean(),
	items: z.array(InboundClientInventoryItemSchema),
});
export type InboundClientInventoryItem = z.infer<
	typeof InboundClientInventoryItemSchema
>;
export type ListInboundClientInventoryResult = z.infer<
	typeof ListInboundClientInventoryResultSchema
>;

export const VerifyHumanMcpGrantResultSchema = z.strictObject({
	allowed: z.boolean(),
	effectiveScopes: SelectedScopesSchema.optional(),
	allowedTools: SelectedToolsSchema.nullable().optional(),
	/** The inherited grant's revision; only for `inheritExistingGrant` requests. */
	consentRevision: z.uuid().optional(),
	reason: z.enum([
		"active",
		"consent_missing",
		"grant_missing",
		"provider_consent_missing",
		"consent_obsolete",
		"selection_replaced",
		"selection_mismatch",
		"client_not_registered",
		"scope_missing",
		"membership_missing",
		"client_not_allowed",
		"grant_store_busy",
		"provider_timeout",
		"provider_unavailable",
	]),
	organizations: z.array(
		z.strictObject({
			organizationId: z.uuid(),
			descopeTenantId: z.string(),
			gatewaySlug: z.string(),
		}),
	),
});

export const ListMcpAuthorizationsInputSchema = z.strictObject({
	resourceUrl: z.url().max(2048).optional(),
	limit: z.number().int().min(1).max(50).default(20),
	offset: z.number().int().min(0).max(10000).default(0),
});
export const McpAuthorizationSchema = z.strictObject({
	mcpServerId: z.string(),
	clientId: z.string(),
	clientName: z.string().nullable(),
	revision: z.uuid(),
	status: z.enum(["active", "revoked"]),
	providerStatus: z.enum(["present", "missing", "unavailable", "not_checked"]),
	/** Null when the provider supplies no expiry, or cannot be checked. */
	expiresAt: z.string().nullable().optional(),
	/** Most recent successful call observed in the last day, not a fresh probe. */
	lastSuccessfulCallAt: z.string().nullable().optional(),
	selectedTenantIds: z.array(z.string()),
	approvedScopes: z.array(z.string()),
	updatedAt: z.string(),
});
export const ListMcpAuthorizationsResultSchema = z.strictObject({
	items: z.array(McpAuthorizationSchema),
	hasMore: z.boolean(),
});
export const DisableMcpAuthorizationInputSchema = z.strictObject({
	mcpServerId: z.string().min(1).max(256),
	clientId: z.string().min(1).max(2048),
	expectedRevision: z.uuid(),
});
export type McpAuthorization = z.infer<typeof McpAuthorizationSchema>;

/**
 * One live Tedix sign-in: a single grant revision an agent installation holds.
 * Labels come from what Tedix recorded at consent time; harnesses send nothing.
 */
export const McpSignInSchema = z.strictObject({
	mcpServerId: z.string(),
	/** The MCP server's app slug when it resolves to exactly one app. */
	serverSlug: z.string().nullable(),
	clientId: z.string(),
	appId: z.string(),
	revision: z.string(),
	clientName: z.string().nullable(),
	/** Where the sign-in lives, e.g. "browser" or "app"; null when unknown. */
	device: z.string().nullable(),
	selectedTenantIds: z.array(z.string()),
	approvedScopes: z.array(z.string()),
	createdAt: z.string(),
	/** Most recent verified use; null until the first refresh after labeling. */
	lastUsedAt: z.string().nullable(),
});
export type McpSignIn = z.infer<typeof McpSignInSchema>;

export const ListMcpSignInsInputSchema = z.strictObject({
	limit: z.number().int().min(1).max(100).default(50),
	offset: z.number().int().min(0).max(10000).default(0),
});
export const ListMcpSignInsResultSchema = z.strictObject({
	items: z.array(McpSignInSchema),
	hasMore: z.boolean(),
	/** True when one agent client already holds the per-client sign-in cap. */
	capWarning: z.boolean(),
});
export type ListMcpSignInsResult = z.infer<typeof ListMcpSignInsResultSchema>;

export const RevokeMcpSignInInputSchema = z.strictObject({
	mcpServerId: z.string().min(1).max(256),
	clientId: z.string().min(1).max(2048),
	revision: z.string().min(1).max(128),
});

/** One member's sign-in as an organization admin sees it. */
export const OrganizationMcpSignInSchema = McpSignInSchema.extend({
	descopeUserId: z.string(),
	memberEmail: z.string().nullable(),
	memberName: z.string().nullable(),
});
export type OrganizationMcpSignIn = z.infer<typeof OrganizationMcpSignInSchema>;

export const ListOrganizationMcpSignInsInputSchema = z.strictObject({
	organizationId: z.string().min(1).max(128),
	limit: z.number().int().min(1).max(100).default(100),
	offset: z.number().int().min(0).max(10000).default(0),
});
export const ListOrganizationMcpSignInsResultSchema = z.strictObject({
	items: z.array(OrganizationMcpSignInSchema),
	hasMore: z.boolean(),
});
export type ListOrganizationMcpSignInsResult = z.infer<
	typeof ListOrganizationMcpSignInsResultSchema
>;

export const RevokeOrganizationMcpSignInInputSchema =
	RevokeMcpSignInInputSchema.extend({
		organizationId: z.string().min(1).max(128),
		descopeUserId: z.string().min(1).max(256),
	});
