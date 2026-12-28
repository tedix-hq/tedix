/** API keys, app adapters and provider connections. */
import type { AdapterConfig, AdapterType } from "../../schema/adapters";
import type { ApiKeyMetadata, ApiKeyScope } from "../../schema/api-keys";
import type { connectionInstances as d1ConnectionInstances } from "../../schema/connection-instances";
import type {
	connectionProviderSettings as d1ConnectionProviderSettings,
	connectionProviders as d1ConnectionProviders,
} from "../../schema/connection-providers";
import { apps, organizations } from "./access";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const apiKeys = pgTable(
	"api_keys",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		name: text("name").notNull(),
		description: text("description"),
		purpose: text("purpose", { enum: ["general", "external_agent_bootstrap"] })
			.notNull()
			.default("general"),
		keyHash: text("key_hash").notNull().unique(),
		keyPreview: text("key_preview").notNull(),
		scopes: jsonb("scopes").$type<ApiKeyScope[]>(),
		environment: text("environment", { enum: ["test", "live"] }).default(
			"test",
		),
		lastUsedAt: text("last_used_at"),
		requestsThisMonth: bigint("requests_this_month", {
			mode: "number",
		}).default(0),
		totalRequests: bigint("total_requests", { mode: "number" }).default(0),
		ipAllowlist: jsonb("ip_allowlist").$type<string[]>(),
		expiresAt: text("expires_at"),
		rateLimit: bigint("rate_limit", { mode: "number" }),
		status: text("status", { enum: ["active", "revoked", "expired"] }).default(
			"active",
		),
		rotatedAt: text("rotated_at"),
		rotationScheduleDays: bigint("rotation_schedule_days", { mode: "number" }),
		previousKeyHash: text("previous_key_hash"),
		previousKeyExpiresAt: text("previous_key_expires_at"),
		revokedAt: text("revoked_at"),
		revokedBy: text("revoked_by"),
		revokeReason: text("revoke_reason"),
		metadata: jsonb("metadata").$type<ApiKeyMetadata>(),
		createdBy: text("created_by"),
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
		index("idx_api_key_org").on(t.organizationId),
		index("idx_api_key_status").on(t.status),
		index("idx_api_key_env").on(t.environment),
		foreignKey({
			name: "api_keys_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		check(
			"api_keys_jsonb_guard",
			sql`((jsonb_typeof(metadata) = 'object'::text) AND (octet_length((metadata)::text) <= 16384) AND (jsonb_typeof(scopes) = 'array'::text) AND (jsonb_typeof(ip_allowlist) = 'array'::text))`,
		),
	],
);
export const appAdapterSecretBindings = pgTable(
	"app_adapter_secret_bindings",
	{
		id: text("id").primaryKey(),
		adapterId: text("adapter_id").notNull(),
		appId: text("app_id").notNull(),
		configPath: text("config_path").notNull(),
		secretId: text("secret_id").notNull(),
		secretScope: text("secret_scope", {
			enum: ["app", "organization"],
		}).notNull(),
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
		uniqueIndex("adapter_binding_unique").on(t.adapterId, t.configPath),
		index("idx_adapter_bindings_app").on(t.appId),
		index("idx_adapter_bindings_secret").on(t.secretId, t.secretScope),
		foreignKey({
			name: "app_adapter_secret_bindings_adapter_id_app_adapters_id_fk",
			columns: [t.adapterId],
			foreignColumns: [appAdapters.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "app_adapter_secret_bindings_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appAdapters = pgTable(
	"app_adapters",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		name: text("name").notNull(),
		displayName: text("display_name"),
		adapterType: text("adapter_type").$type<AdapterType>().notNull(),
		config: jsonb("config").$type<AdapterConfig>(),
		fieldMappings: jsonb("field_mappings").$type<Record<string, string>>(),
		verticals: jsonb("verticals").$type<string[]>(),
		enabled: boolean("enabled").default(true),
		priority: bigint("priority", { mode: "number" }).default(0),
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
		index("idx_app_adapters_type").on(t.adapterType),
		index("idx_app_adapters_enabled").on(t.appId, t.enabled),
		foreignKey({
			name: "app_adapters_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const connectionConnectTickets = pgTable(
	"connection_connect_tickets",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		userId: text("user_id").notNull(),
		providerId: text("provider_id").notNull(),
		scope: text("scope", { enum: ["tenant", "user"] }).notNull(),
		connectionInstanceId: text("connection_instance_id"),
		ticketHash: text("ticket_hash").notNull(),
		status: text("status", { enum: ["staged", "redeemed"] })
			.notNull()
			.default("staged"),
		expiresAt: text("expires_at").notNull(),
		createdAt: text("created_at").notNull(),
		redeemedAt: text("redeemed_at"),
	},
	(t) => [
		uniqueIndex("connection_connect_tickets_hash_idx").on(t.ticketHash),
		index("connection_connect_tickets_user_idx").on(t.organizationId, t.userId),
	],
);
export const connectionInstances = pgTable(
	"connection_instances",
	{
		id: text("id").primaryKey(),
		ownerUserId: text("owner_user_id").notNull(),
		organizationId: text("organization_id"),
		providerId: text("provider_id").notNull(),
		label: text("label").notNull(),
		ownerTeam: text("owner_team"),
		justification: text("justification"),
		dataSensitivity:
			text("data_sensitivity").$type<
				NonNullable<
					(typeof d1ConnectionInstances.$inferSelect)["dataSensitivity"]
				>
			>(),
		tokenIds: jsonb("token_ids").$type<string[]>().notNull(),
		tokenSub: text("token_sub"),
		allowedResources:
			jsonb("allowed_resources").$type<
				NonNullable<
					(typeof d1ConnectionInstances.$inferSelect)["allowedResources"]
				>
			>(),
		/**
		 * What the last check of a shared account found wrong with it. Problems
		 * of a person's accounts are kept with that person instead.
		 */
		problem: text("problem").$type<"missing" | "expired">(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		index("connection_instances_org_provider_idx").on(
			t.organizationId,
			t.providerId,
		),
		index("connection_instances_owner_provider_idx").on(
			t.ownerUserId,
			t.providerId,
		),
	],
);
export const connectionProviderOwnership = pgTable(
	"connection_provider_ownership",
	{
		appId: text("app_id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		createdAt: text("created_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
	},
	(t) => [
		index("connection_provider_ownership_org_idx").on(t.organizationId),
		foreignKey({
			name: "connection_provider_ownership_organization_id_organizations_id_",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const connectionProviderSettings = pgTable(
	"connection_provider_settings",
	{
		organizationId: text("organization_id").notNull(),
		providerId: text("provider_id").notNull(),
		accountMode: text("account_mode")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviderSettings.$inferSelect)["accountMode"]
				>
			>()
			.notNull(),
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
		primaryKey({ columns: [t.organizationId, t.providerId] }),
		foreignKey({
			name: "connection_provider_settings_organization_id_organizations_id_f",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const connectionProviders = pgTable(
	"connection_providers",
	{
		id: text("id").primaryKey(),
		defaultDataSensitivity: text("default_data_sensitivity")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["defaultDataSensitivity"]
				>
			>()
			.notNull()
			.default("confidential"),
		name: text("name").notNull(),
		description: text("description").notNull(),
		icon: text("icon").notNull(),
		category: text("category")
			.$type<
				NonNullable<(typeof d1ConnectionProviders.$inferSelect)["category"]>
			>()
			.notNull(),
		type: text("type")
			.$type<NonNullable<(typeof d1ConnectionProviders.$inferSelect)["type"]>>()
			.notNull(),
		descopeAppId: text("descope_app_id"),
		descopeAppAliases: jsonb("descope_app_aliases").$type<
			NonNullable<
				(typeof d1ConnectionProviders.$inferSelect)["descopeAppAliases"]
			>
		>(),
		sortOrder: bigint("sort_order", { mode: "number" }).notNull().default(0),
		recommendedScope: text("recommended_scope")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["recommendedScope"]
				>
			>()
			.notNull(),
		supportedScopes: jsonb("supported_scopes")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["supportedScopes"]
				>
			>()
			.notNull(),
		requiredScopes: jsonb("required_scopes")
			.$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["requiredScopes"]
				>
			>()
			.notNull(),
		credentialProfile:
			jsonb("credential_profile").$type<
				NonNullable<
					(typeof d1ConnectionProviders.$inferSelect)["credentialProfile"]
				>
			>(),
		oauthConfig:
			jsonb("oauth_config").$type<
				NonNullable<(typeof d1ConnectionProviders.$inferSelect)["oauthConfig"]>
			>(),
		pinnedIssuer: text("pinned_issuer"),
		authorizationResponseIssSupported: boolean(
			"authorization_response_iss_supported",
		),
		registrationProvenance: text("registration_provenance").$type<
			NonNullable<
				(typeof d1ConnectionProviders.$inferSelect)["registrationProvenance"]
			>
		>(),
		dcrException:
			jsonb("dcr_exception").$type<
				NonNullable<(typeof d1ConnectionProviders.$inferSelect)["dcrException"]>
			>(),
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
		uniqueIndex("connection_providers_descope_app_id_unique").on(
			t.descopeAppId,
		),
		index("connection_providers_category_idx").on(t.category),
		index("connection_providers_type_idx").on(t.type),
	],
);
export const providerProbeReceipts = pgTable(
	"provider_probe_receipts",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorUserId: text("actor_user_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("provider_probe_receipts_org_idx").on(t.organizationId, t.expiresAt),
		foreignKey({
			name: "provider_probe_receipts_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const providerProbeResults = pgTable(
	"provider_probe_results",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		actorUserId: text("actor_user_id").notNull(),
		profileId: text("profile_id").notNull(),
		profileDigest: text("profile_digest").notNull(),
		argsDigest: text("args_digest").notNull(),
		accountRevisionDigest: text("account_revision_digest").notNull(),
		expiresAt: text("expires_at").notNull(),
	},
	(t) => [
		index("provider_probe_results_org_idx").on(t.organizationId, t.expiresAt),
		foreignKey({
			name: "provider_probe_results_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
