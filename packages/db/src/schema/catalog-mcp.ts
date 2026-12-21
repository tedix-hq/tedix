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
import {
	TOOL_SCHEMA_DIALECT_VALUES,
	TOOL_SCHEMA_SOURCE_VALUES,
} from "@tedix/api-contract/schemas/tools";
import { sql } from "drizzle-orm";
import {
	index,
	integer,
	real,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { appCatalog } from "./catalog";

export {
	appCatalogMcpPrompts,
	appCatalogMcpResources,
	appCatalogMcpResourceTemplates,
	appCatalogMcpSkills,
} from "./catalog-mcp-content";
export type {
	CatalogMcpPrompt,
	CatalogMcpResource,
	CatalogMcpResourceTemplate,
	CatalogMcpSkill,
	CatalogMcpSkillResource,
	CatalogMcpSkillResources,
	NewCatalogMcpPrompt,
	NewCatalogMcpResource,
	NewCatalogMcpResourceTemplate,
	NewCatalogMcpSkill,
} from "./catalog-mcp-content";

// ============================================
// MCP Tools Table (Discovered Tool Schemas)
// ============================================

/**
 * MCP tools discovered from health checks
 * Separate table to avoid row bloat (tool schemas can be large)
 */
export const appCatalogMcpTools = sqliteTable(
	"app_catalog_mcp_tools",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),

		// Tool identity
		toolName: text("tool_name").notNull(),
		title: text("title"), // Human-readable name (MCP 2025-11-25)
		description: text("description"),

		// MCP input JSON Schema root object (can be large, hence separate table)
		inputSchema: text("input_schema", { mode: "json" })
			.$type<ToolInputJsonSchema>()
			.notNull()
			.default(
				sql`'{"type":"object","properties":{},"additionalProperties":false}'`,
			),

		// Output schema for structuredContent (root may be object/array/scalar)
		outputSchema: text("output_schema", {
			mode: "json",
		}).$type<ToolJsonSchema | null>(),

		// MCP tool icons
		icons: text("icons", { mode: "json" }).$type<ToolIcon[] | null>(),

		// Upstream/catalog execution.taskSupport flattened to top-level
		executionTaskSupport: text(
			"execution_task_support",
		).$type<ToolExecutionTaskSupport | null>(),

		// MCP annotations
		annotations: text("annotations", {
			mode: "json",
		}).$type<ToolAnnotations | null>(),

		// MCP _meta (vendor extensions: audience/priority/provenance, etc.)
		meta: text("meta", { mode: "json" }).$type<Record<
			string,
			JsonValue
		> | null>(),

		// Schema provenance for discovered/catalog-projected MCP tool schemas.
		schemaDialect: text("schema_dialect", {
			enum: TOOL_SCHEMA_DIALECT_VALUES,
		}).$type<ToolSchemaDialect>(),
		schemaSource: text("schema_source", {
			enum: TOOL_SCHEMA_SOURCE_VALUES,
		}).$type<ToolSchemaSource>(),
		schemaSourceRef: text("schema_source_ref"),
		schemaSourceHash: text("schema_source_hash"),
		schemaSyncedAt: text("schema_synced_at"),

		// Tracking
		detectedAt: text("detected_at").notNull(),
		removedAt: text("removed_at"), // Null = still present, set = tool was removed
		lastSeenAt: text("last_seen_at").notNull(),

		// ========================================
		// Test Metrics (aggregated from tool tests)
		// ========================================
		lastTestedAt: text("last_tested_at"),
		lastTestSuccess: integer("last_test_success", { mode: "boolean" }),
		testSuccessRate: real("test_success_rate"), // 0.0 to 1.0, rolling 30 days
		avgLatencyMs: integer("avg_latency_ms"),
		testCount: integer("test_count").default(0),

		// Example I/O (from best successful test)
		exampleInput: text("example_input", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		exampleOutput: text("example_output", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),

		// AI evaluation score (how clear is the tool description)
		aiClarityScore: real("ai_clarity_score"), // 0-10
	},
	(table) => [
		uniqueIndex("mcp_tools_app_name_unique").on(
			table.catalogAppId,
			table.toolName,
		),
		index("mcp_tools_last_tested_idx").on(table.lastTestedAt),
		index("mcp_tools_test_count_idx").on(table.testCount),
		index("mcp_tools_schema_source_idx").on(table.schemaSource),
	],
);

// Tool test types
export const toolTestTypeEnum = ["programmatic", "ai_eval"] as const;
export type ToolTestType = (typeof toolTestTypeEnum)[number];

// Tool test input sources
export const toolTestInputSourceEnum = [
	"schema_generated",
	"ai_generated",
	"manual",
] as const;
export type ToolTestInputSource = (typeof toolTestInputSourceEnum)[number];

// Tool test error classification
export const toolTestErrorClassEnum = [
	"validation",
	"timeout",
	"auth",
	"server_error",
	"unknown",
] as const;
export type ToolTestErrorClass = (typeof toolTestErrorClassEnum)[number];

// ============================================
// Tool Tests Table (Per-Test Records)
// ============================================

/**
 * Tool test history for tracking individual test runs
 * Used for validation, reliability metrics, and AI evaluation
 */
export const appCatalogToolTests = sqliteTable(
	"app_catalog_tool_tests",
	{
		id: text("id").primaryKey(),
		catalogAppId: text("catalog_app_id")
			.notNull()
			.references(() => appCatalog.id, { onDelete: "cascade" }),
		toolName: text("tool_name").notNull(),
		testedAt: text("tested_at").notNull(),

		// ========================================
		// Test Configuration
		// ========================================
		testType: text("test_type").$type<ToolTestType>().notNull(),
		inputSource: text("input_source").$type<ToolTestInputSource>().notNull(),

		// ========================================
		// Results
		// ========================================
		success: integer("success", { mode: "boolean" }).notNull(),
		latencyMs: integer("latency_ms"),
		errorMessage: text("error_message"),
		errorClass: text("error_class").$type<ToolTestErrorClass>(),

		// ========================================
		// I/O Capture
		// ========================================
		inputUsed: text("input_used", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(),
		outputReceived: text("output_received", { mode: "json" }).$type<
			Record<string, JsonValue>
		>(), // Truncated to 10KB
		outputValid: integer("output_valid", { mode: "boolean" }), // Matches expected schema

		// ========================================
		// AI Eval Specific (nullable for programmatic tests)
		// ========================================
		aiModel: text("ai_model"), // e.g., 'llama-3.3-70b'
		aiPromptUsed: text("ai_prompt_used"),
		aiToolSelectionCorrect: integer("ai_tool_selection_correct", {
			mode: "boolean",
		}),
		aiOutputQualityScore: real("ai_output_quality_score"), // 0-10
		aiTokensUsed: integer("ai_tokens_used"),
	},
	(table) => [
		index("tool_tests_tested_at_idx").on(table.testedAt),
		index("tool_tests_success_idx").on(table.success),
		// Composite index for metrics calculation
		index("tool_tests_app_tool_tested_idx").on(
			table.catalogAppId,
			table.toolName,
			table.testedAt,
		),
	],
);

export type CatalogMcpTool = typeof appCatalogMcpTools.$inferSelect;
export type NewCatalogMcpTool = typeof appCatalogMcpTools.$inferInsert;

export type CatalogToolTest = typeof appCatalogToolTests.$inferSelect;
export type NewCatalogToolTest = typeof appCatalogToolTests.$inferInsert;
