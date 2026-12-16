/**
 * App MCP configuration schemas: capabilities, aggregate and sidebar apps,
 * bootstrap info and the MCP server config stored on an app.
 */

import * as z from "zod";
import { JsonValueSchema } from "./common";
import { ConnectionCredentialProfileSchema } from "./connections";
import { HostDelegationSchema } from "./host-delegation";
import { OpenApiWidgetDefaultsSchema } from "./openapi-sync";
import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "./tedi-durable-code";

/**
 * App vertical types
 */
export const VerticalSchema = z.enum([
	"ecommerce",
	"marketplace",
	"automotive",
	"real_estate",
	"jobs",
	"travel",
	"crypto",
	"content",
	"services",
]);
export type Vertical = z.infer<typeof VerticalSchema>;

/**
 * App capabilities schema
 */
export const AppCapabilitiesSchema = z
	.object({
		vertical: VerticalSchema.optional(),
		checkout: z
			.object({
				enabled: z.boolean(),
				methods: z
					.array(z.enum(["native", "redirect", "deeplink", "modal"]))
					.optional(),
				nativePayments: z.boolean().optional(),
				minOrderValue: z.number().optional(),
				currency: z.string().optional(),
			})
			.optional(),
		cart: z
			.object({
				enabled: z.boolean(),
				persistCart: z.boolean().optional(),
				maxItems: z.number().optional(),
				expirationHours: z.number().optional(),
			})
			.optional(),
		wishlist: z
			.object({
				enabled: z.boolean(),
				maxItems: z.number().optional(),
			})
			.optional(),
		compare: z
			.object({
				enabled: z.boolean(),
				maxItems: z.number().optional(),
			})
			.optional(),
		map: z
			.object({
				enabled: z.boolean(),
				defaultCenter: z
					.object({ lat: z.number(), lng: z.number() })
					.optional(),
				defaultZoom: z.number().optional(),
			})
			.optional(),
		externalCta: z
			.object({
				enabled: z.boolean(),
				ctaText: z.string().optional(),
				ctaUrl: z.string().optional(),
				openInNewTab: z.boolean().optional(),
				utmParams: z
					.object({
						source: z.string().optional(),
						medium: z.string().optional(),
						campaign: z.string().optional(),
					})
					.optional(),
			})
			.optional(),
		// Payment methods supported
		paymentMethods: z
			.array(
				z.enum([
					"credit_card",
					"paypal",
					"apple_pay",
					"google_pay",
					"klarna",
					"sofort",
					"ideal",
					"giropay",
					"crypto",
					"bank_transfer",
					"invoice",
				]),
			)
			.optional(),
		// Metadata about capabilities update
		capabilitiesUpdatedAt: z.string().optional(),
		capabilitiesSource: z.enum(["auto", "manual"]).optional(),
	})
	.passthrough();
export type AppCapabilities = z.infer<typeof AppCapabilitiesSchema>;

/**
 * MCP configuration schema
 */
const AggregateAppSchema = z.object({
	/** Source app slug to pull tools from */
	slug: z.string(),
	appId: z
		.string()
		.uuid()
		.describe(
			"Stable app id this entry links to. Slug is kept for display only.",
		),
	/** Prefix for tool names (defaults to slug). Tools become `{prefix}__{toolName}`. */
	prefix: z
		.string()
		.optional()
		.describe("Defaults to the source app slug when omitted."),
	/** Legacy routing hint retained only for stored metadata reads. */
	connectionLabel: z
		.string()
		.optional()
		.describe("Legacy stored routing hint; omitted on new integrations."),
	/** Descope outbound app ID to apply to inherited connection-auth tools. */
	connectionInstanceId: z.uuid().optional(),
	connectionProviderId: z
		.string()
		.optional()
		.describe("Omit to inherit the source app connection provider."),
	connectionScope: z
		.enum(["tenant", "user", "hybrid"])
		.optional()
		.describe("Omit to inherit the source app connection scope."),
	connectionScopes: z
		.array(z.string())
		.optional()
		.describe("Omit to inherit the source app requested connection scopes."),
	/** Trusted query params forwarded to every inherited tool call. */
	forwardedQueryParams: z
		.record(z.string(), z.string())
		.optional()
		.describe(
			"Platform-managed parameters; omitted when no forwarding is configured.",
		),
	/**
	 * Mount only the source's read tools.
	 *
	 * Prefer this over enumerating `toolIds` when the intent is "everything this
	 * source exposes for reading": a list is a snapshot that has to be
	 * recomputed whenever the source changes, and one nobody refreshes silently
	 * withholds every tool added after it was taken.
	 */
	readOnly: z
		.boolean()
		.optional()
		.describe(
			"Mount only source tools whose write capability is read. A tool with no recorded capability is withheld.",
		),
	/**
	 * Allowlist: restrict inherited tools to these exact source
	 * tool_ids. Omit to inherit all of the source app's tools.
	 */
	toolIds: z
		.array(z.string())
		.optional()
		.describe("Omit to include all eligible source tools."),
	/**
	 * Allowlist: restrict inherited tools to those whose endpoint
	 * path starts with one of these prefixes.
	 */
	endpointPrefixes: z
		.array(z.string())
		.optional()
		.describe("Omit when no endpoint prefix restriction is configured."),
});

/** A bootstrap sidebar contains view references, never cached member data. */
export const SidebarAppSchema = z
	.strictObject({
		title: z.string().min(1).max(80),
		tabs: z
			.array(
				z.strictObject({
					id: z
						.string()
						.regex(/^[a-z][a-z0-9_-]*$/)
						.max(80),
					label: z.string().min(1).max(80),
					tool: z
						.string()
						.regex(/^[a-z][a-z0-9_]*$/)
						.max(100),
				}),
			)
			.min(1)
			.max(10),
	})
	.refine(
		(value) =>
			new Set(value.tabs.map((tab) => tab.id)).size === value.tabs.length,
		{
			message: "Sidebar tab IDs must be unique",
		},
	);

export const BootstrapInfoSchema = z
	.strictObject({
		toolId: z.enum(["get_info", "get_connection_info"]).default("get_info"),
		title: z.string().min(1).max(80).optional(),
		description: z.string().min(1).max(600).optional(),
		responseMode: z.enum(["server", "connection"]).default("server"),
		views: z
			.array(
				z.strictObject({
					id: z
						.string()
						.regex(/^[a-z][a-z0-9_-]*$/)
						.max(80),
					label: z.string().min(1).max(80),
					tool: z
						.string()
						.regex(/^[a-z][a-z0-9_]*$/)
						.max(100),
				}),
			)
			.max(10)
			.default([]),
	})
	.refine(
		(value) =>
			new Set(value.views.map((view) => view.id)).size === value.views.length,
		{ message: "Bootstrap view IDs must be unique" },
	);

/**
 * Per-server audience enforcement for AIH client-credentials (M2M) tokens.
 *
 * Set `enforceAll` after migrating the resource's clients to require its
 * exact URL audience for both issuer forms. During migration `enforce`
 * applies the same rule to clients resolved against this server's
 * registrations. Other clients are audited; `auditRetiresAt` flags overdue
 * audit-only decisions in `auth_audience` events.
 */
export const M2mAudiencePolicySchema = z
	.object({
		/** Bumped on every change, so events name the policy they ran under. */
		revision: z.number().int().min(1),
		enforceAll: z.boolean().optional(),
		enforce: z
			.array(
				z
					.object({
						clientId: z.string().min(1).max(200),
						/** When telemetry showed this client sending the URL audience. */
						verifiedAt: z.iso.datetime(),
					})
					.strict(),
			)
			.max(500)
			.default([]),
		auditRetiresAt: z.iso.datetime().optional(),
	})
	.strict();
export type M2mAudiencePolicy = z.infer<typeof M2mAudiencePolicySchema>;

export const MCP_EVENTS_EXTENSION = "io.modelcontextprotocol/events";

export const TenantMcpBindingSchema = z.object({
	sourceAppId: z.string().min(1),
	organizationId: z.string().min(1),
	endpoint: z.url(),
	providerId: z.string().min(1),
});
export type TenantMcpBinding = z.infer<typeof TenantMcpBindingSchema>;

export const McpConfigSchema = z
	.object({
		embeddedHostDelegation: z
			.object({ audience: HostDelegationSchema.shape.audience })
			.strict()
			.optional()
			.describe(
				"Omitted unless this source app opts into provider-owned host delegation.",
			),
		catalogEventCapability: JsonValueSchema.optional(),
		tenantMcpEndpointRequired: z.boolean().optional(),
		tenantMcpBinding: TenantMcpBindingSchema.optional(),
		widgetDomain: z.string().optional(),
		serverName: z.string().optional(),
		serverVersion: z.string().optional(),
		bootstrapInfo: BootstrapInfoSchema.optional(),
		/** Reverse-DNS registry name (e.g. io.github.owner/server); enables the public Server Card. */
		registryName: z.string().optional(),
		corsOrigins: z.array(z.string()).optional(),
		toolTimeout: z.number().optional(),
		widgetCSP: z
			.object({
				connect_domains: z.array(z.string()).optional(),
				resource_domains: z.array(z.string()).optional(),
				frame_domains: z.array(z.string()).optional(),
				redirect_domains: z.array(z.string()).optional(),
			})
			.passthrough()
			.optional(),
		authMode: z
			.enum(["public", "authenticated", "hybrid", "proxy-target"])
			.default("authenticated"),
		/**
		 * Legacy routing hint retained only for stored app metadata reads.
		 * New project-specific credentials must use project-specific
		 * `connectionProviderId` / outbound app IDs instead.
		 */
		connectionLabel: z.string().optional(),
		/** Organization credential access for verified signed-out Poppy calls only. */
		poppyConnection: z
			.object({
				providerId: z.string().min(1),
				mcpServerUrl: z.url(),
				/** App tool ID to permitted upstream tool name. */
				tools: z.record(z.string().min(1), z.string().min(1)),
				connectionInstanceId: z.uuid().optional(),
			})
			.strict()
			.optional(),
		capabilities: z.array(z.string()).default([]),
		descopeResourceId: z.string().optional(),
		expectedAudience: z.string().optional(),
		m2mAudiencePolicy: M2mAudiencePolicySchema.optional(),
		protectedResourceMetadata: z.record(z.string(), JsonValueSchema).optional(),
		toolScopes: z.record(z.string(), z.array(z.string())).optional(),
		chatgptToolAllowlist: z.array(z.string()).optional(),
		scopeDescriptions: z.record(z.string(), z.string()).optional(),
		toolAuthRequirements: z
			.record(
				z.string(),
				z.object({
					authRequired: z.boolean(),
					scopes: z.array(z.string()).optional(),
				}),
			)
			.optional(),
		lastScopesSyncedAt: z.string().optional(),
		/** Descope Policy ID for this MCP server (from Descope Console) */
		policyId: z.string().optional(),
		/** Whether to enforce Descope-issued scope claims (vs D1 toolScopes fallback) */
		enforcePolicies: z.boolean().optional().default(false),
		/** Scope sync configuration */
		scopeSync: z
			.object({
				/** Auto-sync tool scopes to Descope when app config changes */
				enabled: z.boolean().default(false),
				/** Sync strategy: explicit Descope management API or live protected-resource metadata */
				strategy: z
					.enum(["descope-api", "resource-metadata"])
					.default("descope-api"),
				/** Last successful sync timestamp */
				lastSyncedAt: z.string().optional(),
				/** Last sync error message */
				lastError: z.string().optional(),
			})
			.optional(),
		assignmentConfig: z
			.object({
				/** Whether Tedix should materialize this app to matching tedis via FGA */
				mode: z.enum(["manual", "profile-default"]).default("manual"),
				/** Role granted when this app is materialized for a tedi */
				role: z.enum(["operator", "observer"]).default("operator"),
				/** Eligible tedi capability profiles when mode = profile-default */
				capabilityProfiles: z
					.array(
						z.enum([
							"standard",
							"content_admin",
							"org_admin",
							"platform_admin",
						]),
					)
					.optional(),
				/** Optional tedi tags that must all be present */
				requiredTediTags: z.array(z.string()).optional(),
				/** Optional tedi tags that prevent assignment when present */
				excludedTediTags: z.array(z.string()).optional(),
				/** Ordered role/profile rules. First match wins. */
				rules: z
					.array(
						z.object({
							role: z.enum(["operator", "observer"]).default("operator"),
							capabilityProfiles: z
								.array(
									z.enum([
										"standard",
										"content_admin",
										"org_admin",
										"platform_admin",
									]),
								)
								.optional(),
							requiredTediTags: z.array(z.string()).optional(),
							excludedTediTags: z.array(z.string()).optional(),
						}),
					)
					.optional(),
			})
			.optional(),
		// Descope Agentic Identity Hub — consent flow configuration
		consentConfig: z
			.object({
				/** Whether user consent is required before granting scopes (default: true) */
				requireConsent: z.boolean().default(true),
				/** Custom consent page URL (Descope provides a default if not set) */
				consentPageUrl: z.url().optional(),
				/** Scopes granted by default without explicit consent */
				defaultScopes: z.array(z.string()).optional(),
				/** Scopes that always require explicit user consent, even if previously granted */
				sensitiveScopes: z.array(z.string()).optional(),
			})
			.optional(),
		// Descope Agentic Identity Hub — client registration configuration
		clientRegistration: z
			.object({
				/**
				 * Client registration mode:
				 * - cimd: Client ID Metadata Document (recommended, no registration endpoint)
				 * - dcr: Dynamic Client Registration (RFC 7591)
				 * - pre-registered: Only pre-registered clients allowed
				 * - disabled: No client registration accepted
				 */
				mode: z
					.enum(["cimd", "dcr", "pre-registered", "disabled"])
					.default("cimd"),
				/** Allowed redirect URI patterns (glob-style, e.g. "https://example.com/*") */
				allowedRedirectPatterns: z.array(z.string()).optional(),
				/** Require PKCE for all authorization flows (default: true) */
				requirePkce: z.boolean().default(true),
			})
			.optional(),
		/**
		 * Descope Token Vault connection provider ID inherited by generated or
		 * catalog-synced tool rows when tool-level auth does not override it.
		 */
		connectionProviderId: z.string().optional(),
		connectionInstanceId: z.uuid().optional(),
		/** OAuth scopes inherited by generated or catalog-synced tool rows. */
		connectionScopes: z.array(z.string()).optional(),
		/** Token Vault credential scope inherited by generated or catalog-synced tool rows. */
		connectionScope: z
			.enum(["tenant", "user", "hybrid"])
			.default("tenant")
			.optional(),
		/** Credential form and injection metadata for provider-backed tools. */
		credentialProfile: ConnectionCredentialProfileSchema.optional(),
		/**
		 * External REST/OpenAPI projection sync. When enabled, scheduled sync can
		 * refresh `external` app_tools rows from the provider's OpenAPI spec.
		 */
		openApiSync: z
			.object({
				enabled: z.boolean().default(false),
				spec: JsonValueSchema.optional(),
				specUrl: z.string().url().optional(),
				supplementalSpecUrls: z.array(z.string().url()).max(4).optional(),
				baseUrl: z.string().url().optional(),
				namespace: z.string().optional(),
				connectionProviderId: z.string().optional(),
				connectionScope: z.enum(["tenant", "user", "hybrid"]).default("tenant"),
				credentialProfile: ConnectionCredentialProfileSchema.optional(),
				authScopes: z.array(z.string()).optional(),
				authHeader: z.string().optional(),
				authTemplate: z.string().optional(),
				authEncoding: z.enum(["base64"]).optional(),
				staticHeaders: z.record(z.string(), z.string()).optional(),
				includeOperationIds: z.array(z.string()).optional(),
				includePathPrefixes: z.array(z.string()).optional(),
				excludePathPrefixes: z.array(z.string()).optional(),
				stripPathPrefixes: z.array(z.string()).optional(),
				pathReplacements: z.record(z.string(), z.string()).optional(),
				widgetDefaults: OpenApiWidgetDefaultsSchema.optional(),
				widgetOverrides: z
					.record(z.string(), OpenApiWidgetDefaultsSchema)
					.optional(),
				replaceExisting: z.boolean().default(true),
				lastSyncedAt: z.string().optional(),
				lastError: z.string().optional(),
				lastResult: z
					.object({
						totalOperations: z.number().int(),
						planned: z.number().int(),
						created: z.number().int(),
						updated: z.number().int(),
						deleted: z.number().int(),
						inSync: z.number().int(),
						failed: z.number().int(),
					})
					.optional(),
			})
			.optional(),
		/**
		 * Google API Discovery sync. Google publishes Discovery docs instead of
		 * OpenAPI for these APIs, so this has a dedicated source shape while still
		 * generating config-driven external app_tools.
		 */
		googleDiscoverySync: z
			.object({
				enabled: z.boolean().default(false),
				services: z
					.array(
						z.object({
							name: z.string().min(1),
							version: z.string().min(1),
							discoveryUrl: z.string().url().optional(),
						}),
					)
					.optional(),
				connectionProviderId: z.string().optional(),
				connectionScope: z.enum(["tenant", "user", "hybrid"]).default("user"),
				includeMethodIds: z.array(z.string()).optional(),
				excludeMethodIds: z.array(z.string()).optional(),
				replaceExisting: z.boolean().default(true),
				lastSyncedAt: z.string().optional(),
				lastError: z.string().optional(),
				lastResult: z
					.object({
						totalOperations: z.number().int(),
						planned: z.number().int(),
						created: z.number().int(),
						updated: z.number().int(),
						deleted: z.number().int(),
						inSync: z.number().int(),
						failed: z.number().int(),
					})
					.optional(),
			})
			.optional(),
		/**
		 * Per-org/app consent for tool-call PAYLOAD forensics capture (R2 SQL).
		 * `true` = opt in, `false` = opt out, `undefined` = platform default
		 * (`MCP_PAYLOAD_CAPTURE_DEFAULT`). Gates whether redacted request/response
		 * bodies are written to the forensics table — metrics/audit are unaffected.
		 */
		capturePayloads: z.boolean().optional(),
		/** Enable Code Mode — collapses all tools into a single `code` tool via Dynamic Worker Loaders */
		codeMode: z.boolean().optional(),
		/** Exact Interaction reply webhook events for human OAuth hosts. Opt-in, not a background agent. */
		interactionEvents: z.boolean().optional(),
		/**
		 * Webhook delivery (`events/subscribe`) for the ledger events
		 * (Work state, lifecycle, approval, comment and Interaction requests,
		 * Home runs and skill.run.failed).
		 * Requires `interactionEvents`; without it those events stay poll-only.
		 */
		eventWebhooks: z.boolean().optional(),
		/**
		 * Code Mode execution timeout in ms. When unset, the runtime default is
		 * 330000 (apps/mcp/src/mcp/codemode.ts). The max must stay >= that default,
		 * otherwise a configured value would silently cap execution BELOW the
		 * effective default and starve long aggregate Code Mode runs.
		 */
		codeModeTimeout: z
			.number()
			.int()
			.min(5000)
			.max(TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS)
			.optional(),
		/**
		 * Code Mode namespace overrides — maps endpoint prefixes to custom namespace names.
		 * When omitted, namespaces are auto-derived from endpoint prefixes (e.g. "blog/" -> "blog").
		 * Use this to merge related prefixes into one namespace.
		 * Example: { "tediObjectives": "mission", "rationaleRecords": "mission" }
		 */
		codeModeNamespaces: z.record(z.string(), z.string()).optional(),
		/**
		 * Exact tool names to list as top-level MCP tools beside `code` in Code
		 * Mode (for example `get_profile` or a widget tool such as `show_deck`).
		 * Default: none, so Code Mode lists only `code` (plus the session `ask`
		 * and configured catalog rows). Everything stays callable through Code Mode.
		 */
		codeModeNativeTools: z.array(z.string().min(1)).max(50).optional(),
		/** Opt-in fullscreen app on the existing get_info bootstrap tool. */
		sidebarApp: SidebarAppSchema.optional(),
		/**
		 * Custom ES modules injected into the Code Mode sandbox.
		 * Keys are module specifiers (e.g. "helpers.js"), values are ES module source code.
		 * LLM-generated code can `import { fn } from "helpers.js"` to use them.
		 */
		codeModeModules: z.record(z.string(), z.string()).optional(),
		/** Static base instructions sent during MCP init handshake */
		serverInstructions: z.string().optional(),
		/** Whether to auto-append skill catalog to server instructions (default: true) */
		autoAppendSkillInstructions: z.boolean().optional(),
		tediPolicy: z
			.object({
				enabled: z.boolean().default(false),
				tediId: z.string().optional(),
				allowedTools: z.array(z.string()).default([]),
				blockedTools: z.array(z.string()).default([]),
				maxTokens: z.number().default(4096),
				timeoutMs: z.number().default(60000),
				allowedDomains: z.array(z.string()).optional(),
			})
			.optional(),
		/**
		 * Aggregated app slugs whose skills should be registered as `skill://` resources
		 * on this server. The Agent runtime exposes their summaries in MCP guidance
		 * context, with full content available on demand through `mcp_read_resource`
		 * using the resource's exact server and URI.
		 *
		 * Operator-curated: only listed apps get VIP treatment. Avoids context bomb when
		 * many apps are aggregated but only a few have actionable skills.
		 *
		 * Values must match `aggregateApps[].slug` entries on this server.
		 */
		guidanceSkillApps: z.array(z.string()).optional(),
		/**
		 * Exact app-scoped skill slugs deliberately published through the
		 * unauthenticated HTTP Agent Skills index. Skill visibility is an
		 * authenticated organization policy and never implies web publication.
		 */
		publicSkillSlugs: z
			.array(
				z
					.string()
					.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Invalid Agent Skill slug"),
			)
			.max(50)
			.optional(),
		/**
		 * Org-wide MCP aggregator — merges tools from multiple source apps into one server.
		 *
		 * Each entry loads tools from the source app via D1 (internal resolution, no HTTP —
		 * avoids the 522 self-loopback hazard for same-zone apps). Tools are prefixed with
		 * `{prefix}__{toolName}` where prefix defaults to the app slug.
		 *
		 * Auth: rpc-transport tools (most tools) use the caller's JWT + service binding and
		 * need no extra config. external-transport tools should reference a Descope
		 * outbound app ID via their auth config.
		 */
		aggregateApps: z.array(AggregateAppSchema).optional(),
		/** Work thread that receives one comment when this gateway's tool contract changes. */
		contractChangeWorkItemId: z.string().min(1).optional(),
		/** Saved membership settings, restored when an installed app is re-enabled. */
		inactiveAggregateApps: z
			.array(AggregateAppSchema)
			.optional()
			.describe(
				"Absent until gateway membership settings have been saved by the platform.",
			),
		/**
		 * Org workforce aggregator — exposes selected tedi MCP surfaces under stable
		 * Code Mode namespaces such as `cto.*`, `ceo.*`, and `cmo.*`.
		 *
		 * This is intentionally separate from `aggregateApps`: apps are D1 tool
		 * bundles, while tedis are durable runtime assets with their own memory,
		 * rationale, skills, sessions, and Descope AIH MCP registration.
		 */
		aggregateTedis: z
			.array(
				z.object({
					/** Tedi slug to connect to, e.g. "cto" for cto.tedi.tedix.dev/mcp. */
					slug: z.string(),
					/** Code Mode namespace. Defaults to slug. */
					namespace: z.string().optional(),
					/** Main session used by the ask alias. Defaults to "agent:main:main". */
					sessionKey: z.string().optional(),
					/** Explicit MCP URL for non-standard deployments. */
					serverUrl: z.string().url().optional(),
					/** Tedi tool surface. Defaults to "full"; "collaboration" keeps a narrow role-chat/read surface. */
					surface: z.enum(["full", "collaboration"]).optional(),
					/** Optional cache revision for a materialized tedi tool surface. */
					surfaceRev: z.string().optional(),
				}),
			)
			.optional(),
		/**
		 * Query params automatically appended to materialized MCP transport tool rows.
		 * Used by tenant-scoped apps
		 * (e.g. cms-acme → builder.tedix.dev/mcp?org=acme)
		 * where the upstream server uses the query string to scope multi-tenant data.
		 *
		 * Platform-set only — values are trusted as part of app metadata. Threaded
		 * onto each tool's config as `_forwardedQueryParams` during aggregation/
		 * same-zone resolution so the handler can apply them at call time.
		 */
		forwardedQueryParams: z.record(z.string(), z.string()).optional(),
	})
	.passthrough();
export type McpConfig = z.infer<typeof McpConfigSchema>;
