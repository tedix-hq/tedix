import { JsonValueSchema } from "./common";
import { CatalogMcpToolSchema } from "@tedix/api-contract/schemas/catalog-mcp-surface";
import * as z from "zod";

// ============================================================
// Sync Workflow Input/Output
// ============================================================

export const TriggerSyncInputSchema = z.object({
	searchOnly: z
		.boolean()
		.optional()
		.describe(
			"Refresh AI Search from existing enabled catalog records without ingestion or removals.",
		),
	/**
	 * Sync mode:
	 * - "full": Fetch the official registry
	 * - "r2": Read an official registry snapshot from R2
	 * - "upload": Accept JSON data in request body (for small datasets)
	 */
	syncType: z.enum(["full", "incremental", "upload", "r2"]).default("r2"),
	/**
	 * Source dispatch:
	 * - "claude": fetch from Claude MCP Registry API (no r2Path required)
	 * Omit only for explicit R2 maintenance imports.
	 */
	source: z.enum(["claude"]).optional(),
	/**
	 * R2 path to JSON file or folder
	 * Examples:
	 * - "catalog/claude/registry_servers.json" - single official registry snapshot
	 * - "catalog/claude/" - all JSON files in folder
	 */
	r2Path: z.string().optional(),
	/** For upload mode: raw JSON data */
	data: z.record(z.string(), JsonValueSchema).optional(),
});
export type TriggerSyncInput = z.infer<typeof TriggerSyncInputSchema>;

export const TriggerSyncOutputSchema = z.object({
	success: z.boolean(),
	syncLogId: z.string(),
	workflowInstanceId: z.string().optional(),
	message: z.string(),
	/** Files queued for processing (R2 mode) */
	filesQueued: z.array(z.string()).optional(),
});
export type TriggerSyncOutput = z.infer<typeof TriggerSyncOutputSchema>;

// ============================================================
// Claude Registry Sync Input/Output
// ============================================================

export const SyncClaudeRegistryInputSchema = z.object({});
export type SyncClaudeRegistryInput = z.infer<
	typeof SyncClaudeRegistryInputSchema
>;

export const SyncClaudeRegistryOutputSchema = z.object({
	success: z.boolean(),
	serverCount: z.number(),
	syncLogId: z.string().optional(),
	workflowInstanceId: z.string().optional(),
	message: z.string(),
});
export type SyncClaudeRegistryOutput = z.infer<
	typeof SyncClaudeRegistryOutputSchema
>;

// ============================================================
// Scan Workflow Input/Output
// ============================================================

export const TriggerScanInputSchema = z.object({
	limit: z.coerce.number().min(1).max(200).default(50),
	maxAgeHours: z.coerce.number().min(1).max(168).default(24),
	catalogAppIds: z.array(z.string().uuid()).optional(),
});
export type TriggerScanInput = z.infer<typeof TriggerScanInputSchema>;

export const TriggerScanOutputSchema = z.object({
	success: z.boolean(),
	appsQueued: z.number(),
	workflowInstanceId: z.string().optional(),
	message: z.string(),
});
export type TriggerScanOutput = z.infer<typeof TriggerScanOutputSchema>;

export const SetScanConnectionInputSchema = z.object({
	catalogAppId: z.uuid().optional(),
	catalogAppSlug: z.string().min(1).optional(),
	/** Connection provider / Descope outbound app id (e.g. "planetscale"). */
	connectionId: z.string().min(1),
	/** Org whose Token Vault credential the scanner borrows. */
	organizationId: z.uuid(),
	/** Header to inject. Defaults to Authorization. */
	connectionHeader: z.string().min(1).optional(),
	/** Header value template; `{token}` is substituted. Defaults to `Bearer {token}`. */
	connectionTemplate: z.string().min(1).optional(),
});

export const SetScanConnectionOutputSchema = z.object({
	updated: z.boolean(),
	catalogAppId: z.string(),
	catalogAppSlug: z.string(),
	connectionId: z.string(),
	organizationId: z.string(),
	connectionHeader: z.string(),
	connectionTemplate: z.string(),
});

// ============================================================
// Tool Testing Input/Output
// ============================================================

export const TestTypeSchema = z.enum(["programmatic", "ai_eval"]);
export type TestType = z.infer<typeof TestTypeSchema>;

export const InputSourceSchema = z.enum([
	"schema_generated",
	"ai_generated",
	"manual",
]);
export type InputSource = z.infer<typeof InputSourceSchema>;

export const TestErrorClassSchema = z.enum([
	"validation",
	"timeout",
	"auth",
	"server_error",
	"unknown",
]);
export type TestErrorClass = z.infer<typeof TestErrorClassSchema>;

/**
 * Tool test result - individual test run
 */
export const ToolTestResultSchema = z.object({
	id: z.string(),
	catalogAppId: z.string(),
	toolName: z.string(),
	testedAt: z.string(),

	// Test configuration
	testType: TestTypeSchema,
	inputSource: InputSourceSchema,

	// Results
	success: z.boolean(),
	latencyMs: z.number().nullable(),
	errorMessage: z.string().nullable(),
	errorClass: TestErrorClassSchema.nullable(),

	// I/O capture
	inputUsed: z.record(z.string(), JsonValueSchema).nullable(),
	outputReceived: JsonValueSchema.nullable(),
	outputValid: z.boolean().nullable(),

	// AI eval specific
	aiModel: z.string().nullable(),
	aiPromptUsed: z.string().nullable(),
	aiToolSelectionCorrect: z.boolean().nullable(),
	aiOutputQualityScore: z.number().nullable(),
	aiTokensUsed: z.number().nullable(),
});
export type ToolTestResult = z.infer<typeof ToolTestResultSchema>;

/**
 * Extended MCP tool schema with test metrics
 */
export const CatalogMcpToolWithTestsSchema = CatalogMcpToolSchema.extend({
	// Test metrics
	lastTestedAt: z.string().nullable(),
	lastTestSuccess: z.boolean().nullable(),
	testSuccessRate: z.number().nullable(),
	avgLatencyMs: z.number().nullable(),
	testCount: z.number().nullable(),
	exampleInput: z.record(z.string(), JsonValueSchema).nullable(),
	exampleOutput: JsonValueSchema.nullable(),
	aiClarityScore: z.number().nullable(),
});
export type CatalogMcpToolWithTests = z.infer<
	typeof CatalogMcpToolWithTestsSchema
>;

/**
 * Trigger tool test workflow input
 */
export const TriggerToolTestInputSchema = z.object({
	/** Maximum number of tools to test (default 50) */
	limit: z.coerce.number().min(1).max(200).default(50),
	/** Max age in hours before re-testing (default 24) */
	maxAgeHours: z.coerce.number().min(1).max(168).default(24),
	/** Test type: programmatic (fast, free) or ai_eval (smart, costs tokens) */
	testType: TestTypeSchema.default("programmatic"),
	/** Timeout per tool test in ms (default 15000) */
	timeout: z.coerce.number().min(1000).max(60000).default(15000),
	/** Optional: specific app IDs to test tools for */
	appIds: z.array(z.string()).optional(),
	/** Optional: specific tool names to test */
	toolNames: z.array(z.string()).optional(),
});
export type TriggerToolTestInput = z.infer<typeof TriggerToolTestInputSchema>;

/**
 * Trigger tool test workflow output
 */
export const TriggerToolTestOutputSchema = z.object({
	success: z.boolean(),
	toolsQueued: z.number(),
	workflowInstanceId: z.string().optional(),
	message: z.string(),
});
export type TriggerToolTestOutput = z.infer<typeof TriggerToolTestOutputSchema>;

/**
 * Tool test statistics
 */
export const ToolTestStatsSchema = z.object({
	totalTools: z.number(),
	testedTools: z.number(),
	untestedTools: z.number(),
	totalTests: z.number(),
	successfulTests: z.number(),
	failedTests: z.number(),
	overallSuccessRate: z.number(),
	avgLatencyMs: z.number().nullable(),
	testsByType: z.object({
		programmatic: z.number(),
		ai_eval: z.number(),
	}),
	testsByErrorClass: z.record(z.string(), z.number()),
});
export type ToolTestStats = z.infer<typeof ToolTestStatsSchema>;

// ============================================================

/**
 * Get tool tests input
 */
export const GetToolTestsInputSchema = z.object({
	catalogAppId: z.string().optional(),
	toolName: z.string().optional(),
	testType: TestTypeSchema.optional(),
	successOnly: z.boolean().optional(),
	limit: z.coerce.number().int().min(1).max(100).default(50),
	offset: z.coerce.number().int().min(0).default(0),
});
export type GetToolTestsInput = z.infer<typeof GetToolTestsInputSchema>;

/**
 * Get tool tests output
 */
export const GetToolTestsOutputSchema = z.object({
	tests: z.array(ToolTestResultSchema),
	total: z.number(),
	pagination: z.object({
		limit: z.number(),
		offset: z.number(),
		hasMore: z.boolean(),
	}),
});
export type GetToolTestsOutput = z.infer<typeof GetToolTestsOutputSchema>;
