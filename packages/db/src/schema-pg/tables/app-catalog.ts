/** App catalog listings, MCP capabilities, sync and drift. */
import type {
	HealthStatus as CatalogHealthStatus,
	ReviewStatus as CatalogReviewStatus,
	Source as CatalogSource,
} from "../../schema/catalog";
import type {
	ToolTestErrorClass as CatalogToolTestErrorClass,
	ToolTestInputSource as CatalogToolTestInputSource,
	ToolTestType as CatalogToolTestType,
} from "../../schema/catalog-mcp";
import type { CatalogMcpSkillResources } from "../../schema/catalog-mcp-content";
import type {
	ErrorClass as CatalogErrorClass,
	ToolDriftReportItem as CatalogToolDriftReportItem,
	TransportType as CatalogTransportType,
} from "../../schema/catalog-sync";
import { appCatalog, catalogSchema } from "./access";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type {
	ToolExecutionTaskSupport,
	ToolIcon,
	ToolInputJsonSchema,
	ToolJsonSchema,
	ToolSchemaDialect,
	ToolSchemaSource,
} from "@tedix/api-contract/schemas/tools";
import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	doublePrecision,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	uniqueIndex,
} from "drizzle-orm/pg-core";

export const appCatalogBrowseTotals = catalogSchema.table(
	"app_catalog_browse_totals",
	{
		id: text("id").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull(),
		exploreTotal: bigint("explore_total", { mode: "number" }).notNull(),
	},
	(t) => [],
);
export const appCatalogCategoryTotals = catalogSchema.table(
	"app_catalog_category_totals",
	{
		category: text("category").primaryKey(),
		total: bigint("total", { mode: "number" }).notNull(),
	},
	(t) => [index("app_catalog_category_total_idx").on(t.total, t.category)],
);
export const appCatalogChanges = catalogSchema.table(
	"app_catalog_changes",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		changeType: text("change_type")
			.$type<"added" | "removed" | "updated" | "version_bump">()
			.notNull(),
		fieldName: text("field_name"),
		oldValue: text("old_value"),
		newValue: text("new_value"),
		versionBefore: text("version_before"),
		versionAfter: text("version_after"),
		detectedAt: text("detected_at")
			.notNull()
			.default(
				sql.raw(
					"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
				),
			),
		syncLogId: text("sync_log_id"),
	},
	(t) => [
		index("idx_catalog_changes_app").on(t.catalogAppId, t.detectedAt),
		index("idx_catalog_changes_type").on(t.changeType, t.detectedAt),
		foreignKey({
			name: "app_catalog_changes_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogHealthHistory = catalogSchema.table(
	"app_catalog_health_history",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		checkedAt: text("checked_at").notNull(),
		status: text("status").$type<CatalogHealthStatus>().notNull(),
		connectTimeMs: bigint("connect_time_ms", { mode: "number" }),
		totalTimeMs: bigint("total_time_ms", { mode: "number" }),
		transportUsed: text("transport_used").$type<CatalogTransportType>(),
		authState: text("auth_state").$type<"none" | "required" | "failed">(),
		serverVersion: text("server_version"),
		toolCount: bigint("tool_count", { mode: "number" }),
		resourceCount: bigint("resource_count", { mode: "number" }),
		promptCount: bigint("prompt_count", { mode: "number" }),
		errorMessage: text("error_message"),
		errorClass: text("error_class").$type<CatalogErrorClass>(),
	},
	(t) => [
		index("health_history_checked_idx").on(t.checkedAt),
		index("health_history_app_checked_idx").on(
			t.catalogAppId,
			t.checkedAt,
			t.status,
		),
		foreignKey({
			name: "app_catalog_health_history_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpPrompts = catalogSchema.table(
	"app_catalog_mcp_prompts",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		promptName: text("prompt_name").notNull(),
		title: text("title"),
		description: text("description"),
		arguments: jsonb("arguments"),
		icons: jsonb("icons"),
		annotations: jsonb("annotations"),
		meta: jsonb("meta"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_prompts_app_name_unique").on(t.catalogAppId, t.promptName),
		foreignKey({
			name: "app_catalog_mcp_prompts_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpResourceTemplates = catalogSchema.table(
	"app_catalog_mcp_resource_templates",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		name: text("name").notNull(),
		title: text("title"),
		uriTemplate: text("uri_template").notNull(),
		description: text("description"),
		mimeType: text("mime_type"),
		icons: jsonb("icons"),
		annotations: jsonb("annotations"),
		meta: jsonb("meta"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_resource_tpl_app_name_unique").on(t.catalogAppId, t.name),
		foreignKey({
			name: "app_catalog_mcp_resource_templates_catalog_app_id_app_catalog_i",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpResources = catalogSchema.table(
	"app_catalog_mcp_resources",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		uri: text("uri").notNull(),
		name: text("name"),
		title: text("title"),
		description: text("description"),
		mimeType: text("mime_type"),
		icons: jsonb("icons"),
		annotations: jsonb("annotations"),
		meta: jsonb("meta"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_resources_app_uri_unique").on(t.catalogAppId, t.uri),
		foreignKey({
			name: "app_catalog_mcp_resources_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpSkills = catalogSchema.table(
	"app_catalog_mcp_skills",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		skillUri: text("skill_uri").notNull(),
		frontmatter: jsonb("frontmatter")
			.$type<Record<string, JsonValue>>()
			.notNull(),
		resources: jsonb("resources").$type<CatalogMcpSkillResources>().notNull(),
		detectedAt: text("detected_at").notNull(),
		lastSeenAt: text("last_seen_at").notNull(),
	},
	(t) => [
		uniqueIndex("mcp_skills_app_uri_unique").on(t.catalogAppId, t.skillUri),
		index("mcp_skills_app_last_seen_idx").on(t.catalogAppId, t.lastSeenAt),
		foreignKey({
			name: "app_catalog_mcp_skills_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogMcpTools = catalogSchema.table(
	"app_catalog_mcp_tools",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		toolName: text("tool_name").notNull(),
		title: text("title"),
		description: text("description"),
		inputSchema: jsonb("input_schema")
			.$type<ToolInputJsonSchema>()
			.notNull()
			.default(
				sql.raw(
					'\'{"type":"object","properties":{},"additionalProperties":false}\'',
				),
			),
		outputSchema: jsonb("output_schema").$type<ToolJsonSchema | null>(),
		icons: jsonb("icons").$type<ToolIcon[] | null>(),
		executionTaskSupport: text(
			"execution_task_support",
		).$type<ToolExecutionTaskSupport | null>(),
		annotations: jsonb("annotations").$type<ToolAnnotations | null>(),
		meta: jsonb("meta").$type<Record<string, JsonValue> | null>(),
		schemaDialect: text("schema_dialect").$type<ToolSchemaDialect>(),
		schemaSource: text("schema_source").$type<ToolSchemaSource>(),
		schemaSourceRef: text("schema_source_ref"),
		schemaSourceHash: text("schema_source_hash"),
		schemaSyncedAt: text("schema_synced_at"),
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"),
		lastSeenAt: text("last_seen_at").notNull(),
		lastTestedAt: text("last_tested_at"),
		lastTestSuccess: boolean("last_test_success"),
		testSuccessRate: doublePrecision("test_success_rate"),
		avgLatencyMs: bigint("avg_latency_ms", { mode: "number" }),
		testCount: bigint("test_count", { mode: "number" }).default(0),
		exampleInput: jsonb("example_input").$type<Record<string, JsonValue>>(),
		exampleOutput: jsonb("example_output").$type<Record<string, JsonValue>>(),
		aiClarityScore: doublePrecision("ai_clarity_score"),
	},
	(t) => [
		uniqueIndex("mcp_tools_app_name_unique").on(t.catalogAppId, t.toolName),
		index("mcp_tools_last_tested_idx").on(t.lastTestedAt),
		index("mcp_tools_test_count_idx").on(t.testCount),
		index("mcp_tools_schema_source_idx").on(t.schemaSource),
		foreignKey({
			name: "app_catalog_mcp_tools_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
		index("mcp_tools_description_lower_trgm_idx")
			.using(
				"gin",
				sql`lower((coalesce(${t.description}, '')) COLLATE "C") gin_trgm_ops`,
			)
			.where(sql`${t.removedAt} IS NULL`),
		index("mcp_tools_name_title_lower_trgm_idx")
			.using(
				"gin",
				sql`lower((coalesce(${t.toolName}, '') || E'\\x1f' || coalesce(${t.title}, '')) COLLATE "C") gin_trgm_ops`,
			)
			.where(sql`${t.removedAt} IS NULL`),
	],
);
export const appCatalogStoreListings = catalogSchema.table(
	"app_catalog_store_listings",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		source: text("source").$type<CatalogSource>().notNull(),
		sourceAppId: text("source_app_id").notNull(),
		regions: jsonb("regions").$type<string[]>(),
		storeUrl: text("store_url"),
		reviewStatus: text("review_status").$type<CatalogReviewStatus>(),
		authRequired: boolean("auth_required").default(false),
		storeLogoUrl: text("store_logo_url"),
		storeDescription: text("store_description"),
		popularityScore: bigint("popularity_score", { mode: "number" }),
		trendingScore: bigint("trending_score", { mode: "number" }),
		rank: bigint("rank", { mode: "number" }),
		worksWith: jsonb("works_with").$type<string[]>(),
		lastSyncedAt: text("last_synced_at").notNull(),
		rawData: jsonb("raw_data").$type<Record<string, JsonValue>>(),
		createdAt: text("created_at").default(
			sql.raw(
				"to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
			),
		),
	},
	(t) => [
		uniqueIndex("store_listings_source_id_unique").on(t.source, t.sourceAppId),
		// With the source, the catalog numbers never read the wide listing rows.
		index("store_listings_app_source_idx").on(t.catalogAppId, t.source),
		foreignKey({
			name: "app_catalog_store_listings_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const appCatalogSyncLogs = catalogSchema.table(
	"app_catalog_sync_logs",
	{
		id: text("id").primaryKey(),
		syncType: text("sync_type").notNull(),
		source: text("source").$type<CatalogSource>(),
		startedAt: text("started_at").notNull(),
		completedAt: text("completed_at"),
		appsDiscovered: bigint("apps_discovered", { mode: "number" }).default(0),
		appsUpdated: bigint("apps_updated", { mode: "number" }).default(0),
		appsRemoved: bigint("apps_removed", { mode: "number" }).default(0),
		appsFailed: bigint("apps_failed", { mode: "number" }).default(0),
		status: text("status").default("running"),
		error: text("error"),
		details: jsonb("details").$type<Record<string, JsonValue>>(),
	},
	(t) => [index("idx_app_catalog_sync_logs_started").on(t.startedAt, t.id)],
);
export const appCatalogToolTests = catalogSchema.table(
	"app_catalog_tool_tests",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id").notNull(),
		toolName: text("tool_name").notNull(),
		testedAt: text("tested_at").notNull(),
		testType: text("test_type").$type<CatalogToolTestType>().notNull(),
		inputSource: text("input_source")
			.$type<CatalogToolTestInputSource>()
			.notNull(),
		success: boolean("success").notNull(),
		latencyMs: bigint("latency_ms", { mode: "number" }),
		errorMessage: text("error_message"),
		errorClass: text("error_class").$type<CatalogToolTestErrorClass>(),
		inputUsed: jsonb("input_used").$type<Record<string, JsonValue>>(),
		outputReceived: jsonb("output_received").$type<Record<string, JsonValue>>(),
		outputValid: boolean("output_valid"),
		aiModel: text("ai_model"),
		aiPromptUsed: text("ai_prompt_used"),
		aiToolSelectionCorrect: boolean("ai_tool_selection_correct"),
		aiOutputQualityScore: doublePrecision("ai_output_quality_score"),
		aiTokensUsed: bigint("ai_tokens_used", { mode: "number" }),
	},
	(t) => [
		index("tool_tests_tested_at_idx").on(t.testedAt),
		index("tool_tests_success_idx").on(t.success),
		index("tool_tests_app_tool_tested_idx").on(
			t.catalogAppId,
			t.toolName,
			t.testedAt,
		),
		foreignKey({
			name: "app_catalog_tool_tests_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
export const modelsDevModels = pgTable(
	"models_dev_models",
	{
		version: bigint("version", { mode: "number" }).notNull(),
		provider: text("provider").notNull(),
		modelId: text("model_id").notNull(),
		name: text("name").notNull(),
		contextTokens: bigint("context_tokens", { mode: "number" }),
		outputTokens: bigint("output_tokens", { mode: "number" }),
		imageInput: boolean("image_input").notNull().default(false),
		reasoning: boolean("reasoning").notNull().default(false),
		toolCall: boolean("tool_call"),
		fileInput: boolean("file_input"),
		reasoningEfforts: text("reasoning_efforts"),
		inputMicrousdPerMillion: bigint("input_microusd_per_million", {
			mode: "number",
		}),
		outputMicrousdPerMillion: bigint("output_microusd_per_million", {
			mode: "number",
		}),
		cacheReadMicrousdPerMillion: bigint("cache_read_microusd_per_million", {
			mode: "number",
		}),
		cacheWriteMicrousdPerMillion: bigint("cache_write_microusd_per_million", {
			mode: "number",
		}),
	},
	(t) => [
		primaryKey({ columns: [t.version, t.provider, t.modelId] }),
		index("idx_models_dev_models_provider").on(t.version, t.provider),
	],
);
export const modelsDevSnapshots = pgTable(
	"models_dev_snapshots",
	{
		version: bigint("version", { mode: "number" }).primaryKey(),
		fetchedAt: text("fetched_at").notNull(),
		sourceDigest: text("source_digest").notNull(),
		modelCount: bigint("model_count", { mode: "number" }).notNull(),
	},
	(t) => [],
);
export const upstreamDriftReports = catalogSchema.table(
	"upstream_drift_reports",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		catalogAppId: text("catalog_app_id").notNull(),
		catalogAppName: text("catalog_app_name").notNull(),
		addedTools: bigint("added_tools", { mode: "number" }).notNull().default(0),
		removedTools: bigint("removed_tools", { mode: "number" })
			.notNull()
			.default(0),
		changedTools: bigint("changed_tools", { mode: "number" })
			.notNull()
			.default(0),
		drifts: jsonb("drifts").$type<CatalogToolDriftReportItem[]>().notNull(),
		summary: text("summary").notNull(),
		checkedAt: text("checked_at")
			.notNull()
			.$defaultFn(() => new Date().toISOString()),
		resolvedAt: text("resolved_at"),
	},
	(t) => [
		uniqueIndex("drift_reports_catalog_app_unique").on(t.catalogAppId),
		index("drift_reports_checked_idx").on(t.checkedAt),
		foreignKey({
			name: "upstream_drift_reports_catalog_app_id_app_catalog_id_fk",
			columns: [t.catalogAppId],
			foreignColumns: [appCatalog.id],
		})
			.onDelete("cascade")
			.onUpdate("no action"),
	],
);
