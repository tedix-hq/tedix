import { JsonValueSchema } from "./common";
import * as z from "zod";

// ============================================================
// Sync Workflow Input/Output
// ============================================================

// ============================================================
// Claude Registry Sync Input/Output
// ============================================================

// ============================================================
// Scan Workflow Input/Output
// ============================================================

export const TriggerScanInputSchema = z.object({
	limit: z.coerce.number().min(1).max(200).default(50),
	maxAgeHours: z.coerce.number().min(1).max(168).default(24),
	catalogAppIds: z.array(z.string().uuid()).optional(),
});

export const TriggerScanOutputSchema = z.object({
	success: z.boolean(),
	appsQueued: z.number(),
	workflowInstanceId: z.string().optional(),
	message: z.string(),
});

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

export const InputSourceSchema = z.enum([
	"schema_generated",
	"ai_generated",
	"manual",
]);

export const TestErrorClassSchema = z.enum([
	"validation",
	"timeout",
	"auth",
	"server_error",
	"unknown",
]);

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
