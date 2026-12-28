/** Installed apps, their config, secrets and tools. */
import type { AppConfigVersionStatus } from "../../schema/app-config-versions";
import type {
	ToolReviewDiff,
	ToolReviewPendingDefinition,
	ToolReviewState,
} from "../../schema/tools";
import { apps, organizations } from "./access";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	ToolAnnotations,
	ToolInvocationStatus,
	ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { ResultStrategy } from "@tedix/api-contract/schemas/tool-result-strategy";
import type {
	ToolExecutionTaskSupport,
	ToolIcon,
	ToolInputJsonSchema,
	ToolJsonSchema,
	ToolSchemaDialect,
	ToolSchemaSource,
	ToolVisibility,
} from "@tedix/api-contract/schemas/tools";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	foreignKey,
	index,
	jsonb,
	pgTable,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const appConfigVersions = pgTable(
	"app_config_versions",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		appId: text("app_id").notNull(),
		version: bigint("version", { mode: "number" }).notNull(),
		status: text("status")
			.$type<AppConfigVersionStatus>()
			.notNull()
			.default("draft"),
		config: jsonb("config").$type<JsonValue>().notNull(),
		changeSummary: text("change_summary"),
		publishedAt: text("published_at"),
		publishedBy: text("published_by"),
		activatedAt: text("activated_at"),
		activatedBy: text("activated_by"),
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
		uniqueIndex("uniq_app_config_versions_app_version").on(t.appId, t.version),
		index("idx_app_config_versions_status").on(t.status),
		foreignKey({
			name: "app_config_versions_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appSecrets = pgTable(
	"app_secrets",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		name: text("name").notNull(),
		encryptedValue: text("encrypted_value").notNull(),
		hint: text("hint"),
		keyVersion: bigint("key_version", { mode: "number" }).notNull().default(1),
		createdBy: text("created_by"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
	},
	(t) => [
		uniqueIndex("app_secret_unique").on(t.appId, t.name),
		foreignKey({
			name: "app_secrets_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appToolCspDomains = pgTable(
	"app_tool_csp_domains",
	{
		id: text("id").primaryKey().default(sql.raw("gen_random_uuid()::text")),
		appToolId: text("app_tool_id").notNull(),
		domainType: text("domain_type").notNull(),
		domainUrl: text("domain_url").notNull(),
		active: boolean("active").default(true),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_app_tool_csp_domains_tool").on(t.appToolId),
		foreignKey({
			name: "app_tool_csp_domains_app_tool_id_app_tools_id_fk",
			columns: [t.appToolId],
			foreignColumns: [appTools.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appTools = pgTable(
	"app_tools",
	{
		id: text("id").primaryKey(),
		appId: text("app_id").notNull(),
		toolTypeId: text("tool_type_id").notNull(),
		toolId: text("tool_id").notNull(),
		title: text("title").notNull(),
		description: text("description"),
		inputSchema: jsonb("input_schema")
			.$type<ToolInputJsonSchema>()
			.notNull()
			.default(
				sql.raw(
					'\'{"type":"object","properties":{},"additionalProperties":false}\'',
				),
			),
		outputSchema: jsonb("output_schema").$type<ToolJsonSchema>(),
		adapterScope: text("adapter_scope").default("primary"),
		resultStrategy: text("result_strategy")
			.$type<ResultStrategy>()
			.default("merge"),
		outputTemplate: text("output_template"),
		widgetRoute: text("widget_route"),
		widgetKey: text("widget_key"),
		widgetAccessible: boolean("widget_accessible").default(true),
		authRequired: boolean("auth_required").default(false),
		visibility: text("visibility").$type<ToolVisibility>().default("public"),
		icons: jsonb("icons").$type<ToolIcon[]>(),
		executionTaskSupport: text(
			"execution_task_support",
		).$type<ToolExecutionTaskSupport>(),
		annotations: jsonb("annotations").$type<ToolAnnotations>(),
		writeCapability: text("write_capability").$type<ToolWriteCapability>(),
		actionType: text("action_type"),
		sensitiveData: boolean("sensitive_data").notNull().default(false),
		publicEgress: boolean("public_egress").notNull().default(false),
		meta: jsonb("meta").$type<Record<string, JsonValue>>(),
		invocationStatus: jsonb("invocation_status").$type<ToolInvocationStatus>(),
		fileParams: jsonb("file_params").$type<string[]>(),
		widgetDescription: text("widget_description"),
		widgetPrefersBorder: boolean("widget_prefers_border").default(true),
		widgetDomain: text("widget_domain"),
		config: jsonb("config").$type<Record<string, JsonValue>>(),
		schemaDialect: text("schema_dialect").$type<ToolSchemaDialect>(),
		schemaSource: text("schema_source").$type<ToolSchemaSource>(),
		schemaSourceRef: text("schema_source_ref"),
		schemaSourceHash: text("schema_source_hash"),
		schemaSyncedAt: text("schema_synced_at"),
		contractHash: text("contract_hash"),
		enabled: boolean("enabled").default(true),
		reviewState: text("review_state")
			.$type<ToolReviewState>()
			.notNull()
			.default("live"),
		reviewDiff: jsonb("review_diff").$type<ToolReviewDiff>(),
		reviewBatchId: text("review_batch_id"),
		reviewPending: jsonb("review_pending").$type<ToolReviewPendingDefinition>(),
		sortOrder: bigint("sort_order", { mode: "number" }).default(0),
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
		uniqueIndex("idx_app_tool_unique").on(t.appId, t.toolId),
		index("idx_app_tools_app_enabled").on(t.appId, t.enabled),
		index("idx_app_tools_app_review").on(t.appId, t.reviewState),
		index("idx_app_tools_app_sort").on(t.appId, t.sortOrder),
		foreignKey({
			name: "app_tools_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const widgetEvents = pgTable(
	"widget_events",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id").notNull(),
		appId: text("app_id").notNull(),
		sessionId: text("session_id").notNull(),
		eventType: text("event_type").notNull(),
		itemId: text("item_id"),
		itemPosition: bigint("item_position", { mode: "number" }),
		widgetKey: text("widget_key"),
		displayMode: text("display_mode"),
		metadata: jsonb("metadata"),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		index("idx_widget_events_org").on(t.organizationId),
		index("idx_widget_events_app").on(t.appId),
		index("idx_widget_events_session").on(t.sessionId),
		index("idx_widget_events_type").on(t.eventType),
		index("idx_widget_events_widget").on(t.widgetKey),
		index("idx_widget_events_created").on(t.createdAt),
		index("idx_widget_events_item").on(t.itemId),
		foreignKey({
			name: "widget_events_organization_id_organizations_id_fk",
			columns: [t.organizationId],
			foreignColumns: [organizations.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		foreignKey({
			name: "widget_events_app_id_apps_id_fk",
			columns: [t.appId],
			foreignColumns: [apps.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
