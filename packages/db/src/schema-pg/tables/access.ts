import type { OrganizationStorageSource } from "../../schema/deletion-inventory";
import type {
	OrganizationFeatures,
	OrganizationMetadata,
} from "../../schema/organizations";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";
import type { HandoverItem } from "@tedix/api-contract/schemas/member-removal";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import type {
	AppStatus as CatalogAppStatus,
	AuthType as CatalogAuthType,
	CatalogToolSource,
	Category as CatalogCategory,
	ConnectorType as CatalogConnectorType,
	DeveloperType as CatalogDeveloperType,
	DistributionChannel as CatalogDistributionChannel,
	FirstSeen as CatalogFirstSeen,
	HealthData as CatalogHealthData,
	HealthStatus as CatalogHealthStatus,
	McpMetadata as CatalogMcpMetadata,
	ReviewStatus as CatalogReviewStatus,
	RichContent as CatalogRichContent,
	Scores as CatalogScores,
	SystemHints as CatalogSystemHints,
} from "../../schema/catalog";
import type { UpstreamHealthRecord } from "@tedix/api-contract/schemas/upstream-health";
import {
	pgSchema,
	pgTable,
	text,
	jsonb,
	bigint,
	boolean,
	timestamp,
	primaryKey,
	foreignKey,
	uniqueIndex,
	index,
} from "drizzle-orm/pg-core";
import type { AppMetadata } from "../../schema/apps";

/**
 * Tables an access check reads or writes. A new isolate builds every table of a
 * file it imports, so code on the gateway's grant path imports only this file:
 * a table here can only reference tables here.
 */

export const catalogSchema = pgSchema("catalog");

export const appCatalog = catalogSchema.table(
	"app_catalog",
	{
		id: text("id").primaryKey(),
		slug: text("slug").unique(),
		name: text("name").notNull(),
		description: text("description"),
		modelDescription: text("model_description"),
		baseUrl: text("base_url"),
		mcpEndpointNormalized: text("mcp_endpoint_normalized"),
		mcpEndpointHash: text("mcp_endpoint_hash"),
		connectorType: text("connector_type")
			.$type<CatalogConnectorType>()
			.notNull(),
		distributionChannel: text(
			"distribution_channel",
		).$type<CatalogDistributionChannel>(),
		developerType: text("developer_type").$type<CatalogDeveloperType>(),
		status: text("status").$type<CatalogAppStatus>().default("ENABLED"),
		category: text("category").$type<CatalogCategory>(),
		developer: text("developer"),
		website: text("website"),
		privacyPolicy: text("privacy_policy"),
		termsOfService: text("terms_of_service"),
		isDiscoverable: boolean("is_discoverable").default(true),
		exploreShadowed: boolean("explore_shadowed").notNull().default(false),
		service: text("service"),
		logoUrl: text("logo_url"),
		logoUrlDark: text("logo_url_dark"),
		keywordsForDiscovery: jsonb("keywords_for_discovery").$type<
			string[] | null
		>(),
		keywordsForTriggering: jsonb("keywords_for_triggering").$type<
			string[] | null
		>(),
		version: text("version"),
		versionId: text("version_id"),
		versionNotes: text("version_notes"),
		reviewStatus: text("review_status").$type<CatalogReviewStatus>(),
		seoDescription: text("seo_description"),
		screenshots: jsonb("screenshots").$type<string[] | null>(),
		categories: jsonb("categories").$type<string[] | null>(),
		subCategories: jsonb("sub_categories").$type<string[] | null>(),
		hasWrites: boolean("has_writes").default(false),
		hasInteractive: boolean("has_interactive").default(false),
		hasFileSearch: boolean("has_file_search").default(false),
		hasDeepResearch: boolean("has_deep_research").default(false),
		hasSync: boolean("has_sync").default(false),
		authTypes: jsonb("auth_types").$type<CatalogAuthType[]>(),
		supportsFullActions: boolean("supports_full_actions"),
		mcpToolCount: bigint("mcp_tool_count", { mode: "number" }).default(0),
		mcpResourceCount: bigint("mcp_resource_count", { mode: "number" }).default(
			0,
		),
		mcpPromptCount: bigint("mcp_prompt_count", { mode: "number" }).default(0),
		protocolVersion: text("protocol_version"),
		supportsResources: boolean("supports_resources").default(false),
		supportsPrompts: boolean("supports_prompts").default(false),
		supportsSampling: boolean("supports_sampling").default(false),
		supportsRoots: boolean("supports_roots").default(false),
		healthStatus: text("health_status")
			.$type<CatalogHealthStatus>()
			.default("unknown"),
		safetyStatus: text("safety_status"),
		mcpMetadata: jsonb("mcp_metadata").$type<CatalogMcpMetadata>(),
		healthData: jsonb("health_data").$type<CatalogHealthData>(),
		scores: jsonb("scores").$type<CatalogScores>(),
		systemHints: jsonb("system_hints").$type<CatalogSystemHints>(),
		firstSeen: jsonb("first_seen").$type<CatalogFirstSeen>(),
		richContent: jsonb("rich_content").$type<CatalogRichContent>(),
		documentationUrl: text("documentation_url"),
		supportUrl: text("support_url"),
		scanAuthHeaders: text("scan_auth_headers"),
		scanConnectionId: text("scan_connection_id"),
		scanConnectionHeader: text("scan_connection_header"),
		scanConnectionTemplate: text("scan_connection_template"),
		scanOrganizationId: text("scan_organization_id"),
		scanClientCredentialsTokenUrl: text("scan_client_credentials_token_url"),
		rawData: jsonb("raw_data").$type<Record<string, JsonValue>>(),
		sourceCreatedAt: text("source_created_at"),
		lastSyncedAt: text("last_synced_at").notNull(),
		syncSource: text("sync_source").default("api"),
		toolSource: text("tool_source")
			.$type<CatalogToolSource>()
			.notNull()
			.default("upstream_mcp"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		vendorKey: text("vendor_key"),
	},
	(t) => [
		index("app_catalog_name_idx").on(t.name),
		index("app_catalog_vendor_key_idx").on(t.vendorKey),
		index("app_catalog_connector_type_idx").on(t.connectorType),
		index("app_catalog_category_idx").on(t.category),
		index("app_catalog_distribution_channel_idx").on(t.distributionChannel),
		index("app_catalog_status_idx").on(t.status),
		index("app_catalog_is_discoverable_idx").on(t.isDiscoverable),
		index("app_catalog_developer_type_idx").on(t.developerType),
		index("app_catalog_health_status_idx").on(t.healthStatus),
		index("app_catalog_mcp_endpoint_idx").on(t.mcpEndpointNormalized),
		index("app_catalog_tool_source_idx").on(t.toolSource),
		uniqueIndex("app_catalog_mcp_endpoint_hash_unique").on(t.mcpEndpointHash),
		index("app_catalog_explore_name_idx")
			.on(t.name)
			.where(
				sql`((is_discoverable = true) AND (status = 'ENABLED'::text) AND (review_status = 'RELEASED'::text) AND (developer_type = ANY (ARRAY['TRUSTED_PARTNER'::text, 'OAI'::text, 'THIRD_PARTY'::text])) AND (explore_shadowed = false))`,
			),
		index("app_catalog_public_browse_name_idx")
			.on(t.name)
			.where(
				sql`((is_discoverable = true) AND (status = 'ENABLED'::text) AND (review_status = 'RELEASED'::text) AND (developer_type = ANY (ARRAY['TRUSTED_PARTNER'::text, 'OAI'::text, 'THIRD_PARTY'::text])))`,
			),
		index("app_catalog_search_lower_trgm_idx").using(
			"gin",
			sql`lower((coalesce(${t.name}, '') || E'\\x1f' || coalesce(${t.description}, '') || E'\\x1f' || coalesce(${t.developer}, '') || E'\\x1f' || coalesce(${t.slug}, '') || E'\\x1f' || coalesce(${t.modelDescription}, '') || E'\\x1f' || coalesce(${t.seoDescription}, '') || E'\\x1f' || coalesce(${t.keywordsForDiscovery}::text, '') || E'\\x1f' || coalesce(${t.keywordsForTriggering}::text, '') || E'\\x1f' || coalesce(${t.categories}::text, '') || E'\\x1f' || coalesce(${t.subCategories}::text, '')) COLLATE "C") gin_trgm_ops`,
		),
	],
);

export const organizations = pgTable(
	"organizations",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		slug: text("slug").notNull().unique(),
		type: text("type").notNull().default("organization"),
		descopeTenantId: text("descope_tenant_id").unique(),
		logoUrl: text("logo_url"),
		description: text("description"),
		appsCount: bigint("apps_count", { mode: "number" }).default(0),
		features: jsonb("features")
			.$type<OrganizationFeatures>()
			.notNull()
			.default({ os: false }),
		metadata: jsonb("metadata").$type<OrganizationMetadata>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("organizations_slug_unique").on(t.slug),
		index("organizations_type_idx").on(t.type),
		uniqueIndex("organizations_descope_tenant_id_unique")
			.on(t.descopeTenantId)
			.where(sql`(descope_tenant_id IS NOT NULL)`),
	],
);

export const organizationMembers = pgTable(
	"organization_members",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id"),
		email: text("email").notNull(),
		name: text("name"),
		avatarUrl: text("avatar_url"),
		kind: text("kind", { enum: ["human", "external_agent", "browser_agent"] })
			.notNull()
			.default("human"),
		representedUserId: text("represented_user_id"),
		role: text("role", { enum: ["owner", "admin", "member", "viewer"] })
			.notNull()
			.default("member"),
		customPermissions:
			jsonb("custom_permissions").$type<OrganizationPermission[]>(),
		status: text("status", {
			enum: ["active", "invited", "deactivated", "left"],
		}).default("active"),
		invitedAt: text("invited_at"),
		inviteAcceptedAt: text("invite_accepted_at"),
		invitedBy: text("invited_by"),
		lastActiveAt: text("last_active_at"),
		/**
		 * The person's own away period and who answers for them then. Nothing runs
		 * when it ends; readers compare `awayUntil` with the clock.
		 */
		awayFrom: text("away_from"),
		awayUntil: text("away_until"),
		coverUserId: text("cover_user_id"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_org_member_user")
			.on(t.organizationId, t.userId)
			.where(sql`${t.userId} IS NOT NULL`),
		index("idx_org_members_canonical_user").on(t.userId),
		index("idx_org_members_email").on(t.email),
		index("idx_org_members_status").on(t.status),
		index("idx_org_members_role").on(t.role),
		index("idx_org_members_cover")
			.on(t.organizationId, t.coverUserId)
			.where(sql`${t.coverUserId} IS NOT NULL`),
		foreignKey({
			name: "organization_members_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);

export const memberRemovalRecords = pgTable(
	"member_removal_records",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organizations.id, { onDelete: "cascade" }),
		memberId: text("member_id").notNull(),
		name: text("name"),
		email: text("email").notNull(),
		role: text("role", { enum: ["owner", "admin", "member", "viewer"] }),
		removedAt: text("removed_at").notNull(),
		removedBy: text("removed_by").notNull(),
		removedById: text("removed_by_id").notNull(),
		items: jsonb("items").$type<HandoverItem[]>(),
	},
	(t) => [
		index("idx_member_removal_records_org_date").on(
			t.organizationId,
			t.removedAt,
			t.id,
		),
	],
);

export const apps = pgTable(
	"apps",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		slug: text("slug").notNull(),
		description: text("description"),
		customMcpDomain: text("custom_mcp_domain").unique(),
		openaiChallengeToken: text("openai_challenge_token"),
		openaiAppId: text("openai_app_id"),
		appStoreStatus: text("app_store_status", {
			enum: [
				"draft",
				"pending_verification",
				"pending_review",
				"approved",
				"rejected",
			],
		}).default("draft"),
		discoveryStatus: text("discovery_status", {
			enum: ["pending", "discovered", "scraping", "scraped", "failed"],
		}).default("pending"),
		primaryDomain: text("primary_domain"),
		visibility: text("visibility", {
			enum: ["public", "private", "disabled"],
		}).default("private"),
		logoUrl: text("logo_url"),
		metadata: jsonb("metadata").$type<AppMetadata>(),
		upstreamHealth: jsonb("upstream_health").$type<UpstreamHealthRecord>(),
		gatingMetadata: jsonb("gating_metadata").$type<Record<string, JsonValue>>(),
		sourceAppId: text("source_app_id"),
		catalogAppId: text("catalog_app_id"),
		activeConfigVersionId: text("active_config_version_id"),
		latestConfigVersion: bigint("latest_config_version", { mode: "number" })
			.notNull()
			.default(0),
		extractedAt: text("extracted_at"),
		aiSearchSyncedAt: text("ai_search_synced_at"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
		updatedAt: text("updated_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("uniq_app_org_slug").on(t.organizationId, t.slug),
		index("idx_app_slug").on(t.slug),
		index("idx_app_primary_domain").on(t.primaryDomain),
		index("idx_app_discovery").on(t.discoveryStatus),
		index("idx_app_visibility").on(t.visibility),
		index("idx_app_active_config_version").on(t.activeConfigVersionId),
		index("idx_app_source").on(t.sourceAppId),
		index("idx_app_catalog").on(t.catalogAppId),
		index("idx_app_mcp_audience").on(
			sql`COALESCE(NULLIF(${t.metadata} #>> '{mcpConfig,expectedAudience}', ''), 'https://' || COALESCE(${t.customMcpDomain}, ${t.slug} || '.mcp.tedix.dev') || '/mcp')`,
		),
		index("idx_app_mcp_descope_resource").on(
			sql`(${t.metadata} #>> '{mcpConfig,descopeResourceId}')`,
		),
		foreignKey({
			name: "apps_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "apps_source_app_id_apps_id_fk",
			columns: [t.sourceAppId],
			foreignColumns: [t.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
		foreignKey({
			name: "apps_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("set null")
			.onUpdate("no action"),
	],
);

export const mcpConsentGrants = pgTable(
	"mcp_consent_grants",
	{
		descopeUserId: text("descope_user_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		revision: text("revision").notNull(),
		appId: text("app_id").notNull(),
		clientName: text("client_name"),
		device: text("device"),
		selectedTenantIds: jsonb("selected_tenant_ids").$type<string[]>().notNull(),
		approvedScopes: jsonb("approved_scopes").$type<string[]>().notNull(),
		selectedTools: jsonb("selected_tools").$type<string[]>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		lastUsedAt: text("last_used_at"),
	},
	(t) => [
		primaryKey({
			columns: [t.descopeUserId, t.mcpServerId, t.clientId, t.revision],
		}),
	],
);

export const mcpConsentPending = pgTable(
	"mcp_consent_pending",
	{
		descopeUserId: text("descope_user_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		appId: text("app_id").notNull(),
		clientName: text("client_name"),
		device: text("device"),
		revision: text("revision").notNull(),
		expectedActiveRevision: text("expected_active_revision"),
		selectedTenantIds: jsonb("selected_tenant_ids").$type<string[]>().notNull(),
		approvedScopes: jsonb("approved_scopes").$type<string[]>().notNull(),
		selectedTools: jsonb("selected_tools").$type<string[]>(),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({
			columns: [t.descopeUserId, t.mcpServerId, t.clientId, t.revision],
		}),
	],
);

export const mcpAccessTokenRevocations = pgTable(
	"mcp_access_token_revocations",
	{
		accessTokenDigest: text("access_token_digest").primaryKey(),
		retainUntil: bigint("retain_until", { mode: "number" }).notNull(),
	},
	(t) => [
		index("mcp_access_token_revocations_retain_until_idx").on(t.retainUntil),
	],
);

export const mcpConsentSelections = pgTable(
	"mcp_consent_selections",
	{
		descopeUserId: text("descope_user_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		appId: text("app_id").notNull(),
		clientName: text("client_name"),
		device: text("device"),
		revision: text("revision").notNull(),
		status: text("status", { enum: ["active", "revoked"] }).notNull(),
		selectedTenantIds: jsonb("selected_tenant_ids").$type<string[]>().notNull(),
		approvedScopes: jsonb("approved_scopes").$type<string[]>().notNull(),
		selectedTools: jsonb("selected_tools").$type<string[]>(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		updatedAt: text("updated_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		primaryKey({
			columns: [t.descopeUserId, t.mcpServerId, t.clientId],
		}),
	],
);

export const mcpInboundClientAttempts = pgTable(
	"mcp_inbound_client_attempts",
	{
		organizationId: text("organization_id").notNull(),
		mcpServerId: text("mcp_server_id").notNull(),
		clientId: text("client_id").notNull(),
		clientName: text("client_name"),
		lastStage: text("last_stage", { enum: ["consent", "grant"] }).notNull(),
		lastMode: text("last_mode", {
			enum: ["none", "audit", "enforce", "invalid"],
		}).notNull(),
		lastListed: boolean("last_listed").notNull(),
		lastAllowed: boolean("last_allowed").notNull(),
		attemptCount: bigint("attempt_count", { mode: "number" })
			.notNull()
			.default(1),
		deniedCount: bigint("denied_count", { mode: "number" })
			.notNull()
			.default(0),
		firstSeenAt: text("first_seen_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		primaryKey({
			columns: [t.organizationId, t.mcpServerId, t.clientId],
		}),
		index("mcp_inbound_client_attempts_org_seen_idx").on(
			t.organizationId,
			t.lastSeenAt,
		),
	],
);

export const auditDeliveryOutbox = pgTable(
	"audit_delivery_outbox",
	{
		id: text("id").primaryKey(),
		ignoreDuplicates: boolean("ignore_duplicates").notNull().default(false),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		actorType: text("actor_type").notNull(),
		action: text("action").notNull(),
		resourceType: text("resource_type").notNull(),
		resourceId: text("resource_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		timestamp: timestamp("timestamp", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		traceId: text("trace_id"),
	},
	(t) => [
		index("idx_audit_delivery_outbox_org_timestamp").on(
			t.organizationId,
			t.timestamp,
		),
		index("idx_audit_delivery_outbox_timestamp_id").on(t.timestamp, t.id),
		index("idx_audit_delivery_outbox_org_timestamp_id").on(
			t.organizationId,
			t.timestamp,
			t.id,
		),
		index("idx_audit_delivery_outbox_org_actor_timestamp").on(
			t.organizationId,
			t.actorId,
			t.timestamp,
		),
	],
);

export const auditEvents = pgTable(
	"audit_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorId: text("actor_id").notNull(),
		actorType: text("actor_type").notNull(),
		action: text("action").notNull(),
		resourceType: text("resource_type").notNull(),
		resourceId: text("resource_id"),
		metadata: jsonb("metadata").$type<Record<string, JsonValue>>(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		timestamp: timestamp("timestamp", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		traceId: text("trace_id"),
	},
	(t) => [
		index("idx_audit_events_org_timestamp").on(t.organizationId, t.timestamp),
		index("idx_audit_events_trace_id_timestamp").on(t.traceId, t.timestamp),
		index("idx_audit_events_timestamp").on(t.timestamp),
		index("idx_audit_events_action_timestamp").on(t.action, t.timestamp),
		index("idx_audit_events_resource").on(
			t.organizationId,
			t.resourceType,
			t.resourceId,
			t.timestamp,
		),
		index("idx_audit_events_org_actor_timestamp").on(
			t.organizationId,
			t.actorId,
			t.timestamp,
		),
	],
);

export const organizationStorageDeletions = pgTable(
	"organization_storage_deletions",
	{
		organizationId: text("organization_id").primaryKey(),
		operationId: text("operation_id").notNull(),
		startedAt: text("started_at").notNull(),
	},
	(t) => [],
);

export const organizationStorageWrites = pgTable(
	"organization_storage_writes",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		source: text("source").$type<OrganizationStorageSource>().notNull(),
	},
	(t) => [index("organization_storage_writes_org_idx").on(t.organizationId)],
);
