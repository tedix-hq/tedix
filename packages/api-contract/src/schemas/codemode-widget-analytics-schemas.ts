import * as z from "zod";

// =============================================================================
// Code Mode Analytics schemas
// =============================================================================

/**
 * Per-namespace aggregate derived from Code Mode `rpc` events.
 */
export const CodemodeNamespaceSummarySchema = z.object({
	namespace: z.string(),
	totalCalls: z.number().int(),
	successCalls: z.number().int(),
	failedCalls: z.number().int(),
	/** Success percentage, 0–100 with one decimal place. */
	successRate: z.number(),
	avgDurationMs: z.number().int(),
});

/**
 * Per-tool RPC breakdown from Code Mode `rpc` events.
 */
export const CodemodeToolStatSchema = z.object({
	/** "ns.tool" compound name as written by apps/mcp. */
	toolName: z.string(),
	namespace: z.string(),
	totalCalls: z.number().int(),
	successCalls: z.number().int(),
	failedCalls: z.number().int(),
	successRate: z.number(),
	avgDurationMs: z.number().int(),
	/** Median (p50) duration in ms, weighted by Analytics Engine sampling. */
	p50DurationMs: z.number().int(),
});

/**
 * Execution-level summary from Code Mode `exec` events.
 */
export const CodemodeExecSummarySchema = z.object({
	totalExecs: z.number().int(),
	successExecs: z.number().int(),
	failedExecs: z.number().int(),
	successRate: z.number(),
	avgDurationMs: z.number().int(),
	/** Average number of tool RPC calls per execution. */
	avgToolCount: z.number(),
	/** Average number of distinct namespaces accessed per execution. */
	avgNamespaceCount: z.number(),
});

/**
 * Output schema for the `getCodemodeAnalyticsSummary` procedure.
 */
export const CodemodeAnalyticsSummarySchema = z.object({
	byNamespace: z.array(CodemodeNamespaceSummarySchema),
	topTools: z.array(CodemodeToolStatSchema),
	execSummary: CodemodeExecSummarySchema,
});

/** Org-scoped health of external-agent credential validation at the MCP edge. */
export const ExternalAgentValidationSloSchema = z.object({
	from: z.string().datetime(),
	to: z.string().datetime(),
	status: z.enum([
		"healthy",
		"degraded",
		"no_data",
		"query_unavailable",
		"unconfigured",
	]),
	configured: z.boolean(),
	hasData: z.boolean(),
	latestValidationAt: z
		.string()
		.datetime()
		.nullable()
		.describe("Null when the requested window contains no validation samples."),
	/** Lag from the requested `to` boundary to the newest validation sample. */
	freshnessLagMs: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe("Null when no latest validation sample is available."),
	totalValidations: z.number().int(),
	successfulValidations: z.number().int(),
	inactiveValidations: z.number().int(),
	unavailableValidations: z.number().int(),
	/** Percentage of validations completed without a dependency failure. */
	availabilityPercent: z.number(),
	avgLatencyMs: z.number().int(),
});

/** Consent-aware, content-free lifecycle health for the white-label widget. */
export const WidgetLifecycleHealthSchema = z.object({
	from: z.string().datetime(),
	to: z.string().datetime(),
	status: z.enum([
		"healthy",
		"degraded",
		"no_data",
		"query_unavailable",
		"unconfigured",
	]),
	configured: z.boolean(),
	hasData: z.boolean(),
	latestEventAt: z
		.string()
		.datetime()
		.nullable()
		.describe("Null until the consented window contains a lifecycle event."),
	totalEvents: z.number().int().nonnegative(),
	readyEvents: z.number().int().nonnegative(),
	sessionAttempts: z.number().int().nonnegative(),
	failedSessions: z.number().int().nonnegative(),
	messageSubmissions: z.number().int().nonnegative(),
	firstTokens: z.number().int().nonnegative(),
	completedAnswers: z.number().int().nonnegative(),
	cancelledAnswers: z.number().int().nonnegative(),
	failedAnswers: z.number().int().nonnegative(),
	avgReadyMs: z.number().int().nonnegative(),
	avgSessionMs: z.number().int().nonnegative(),
	avgFirstTokenMs: z.number().int().nonnegative(),
	avgAnswerMs: z.number().int().nonnegative(),
});

/** Provider-owned view of signed, content-free embedded widget activity. */
export const EmbeddedProviderActivitySchema = z.object({
	from: z.string().datetime(),
	to: z.string().datetime(),
	tenants: z.array(
		z.object({
			installationId: z.uuid(),
			externalTenantId: z.string(),
			activeUsers: z.number().int().nonnegative(),
			sessions: z.number().int().nonnegative(),
			events: z.number().int().nonnegative(),
			lastSeenAt: z.string().datetime(),
		}),
	),
	users: z.array(
		z.object({
			installationId: z.uuid(),
			externalTenantId: z.string(),
			hostUserId: z.string(),
			hostUserLabel: z
				.string()
				.nullable()
				.describe("Optional host-authenticated display label for this user."),
			hostRole: z
				.string()
				.nullable()
				.describe(
					"Optional role supplied by the authenticated host application.",
				),
			sessions: z.number().int().nonnegative(),
			events: z.number().int().nonnegative(),
			lastSeenAt: z.string().datetime(),
		}),
	),
	recent: z.array(
		z.object({
			id: z.string(),
			installationId: z.uuid(),
			externalTenantId: z.string(),
			hostUserId: z.string(),
			hostUserLabel: z
				.string()
				.nullable()
				.describe("Optional host-authenticated display label for this user."),
			eventType: z.string(),
			createdAt: z.string().datetime(),
		}),
	),
});

export const WidgetLifecycleEventSchema = z
	.object({
		event: z.enum([
			"ready",
			"opened",
			"closed",
			"error",
			"performance",
			"message_submitted",
			"first_token",
			"answer_completed",
			"answer_cancelled",
			"answer_failed",
			"client_turn_milestone",
		]),
		milestone: z
			.enum([
				"ready",
				"session",
				"submitted",
				"acknowledged",
				"workspace_opened",
				"first_phase",
				"first_text",
				"terminal_received",
				"rendered",
				"reconnect_started",
				"reconnect_recovered",
				"failed",
			])
			.optional()
			.describe("Present only for content-free client turn measurements."),
		surface: z
			.enum(["native_os", "embedded_widget"])
			.optional()
			.describe("Present only for client turn measurements."),
		conversationId: z
			.string()
			.min(8)
			.max(128)
			.optional()
			.describe("Present only when a measured turn has a conversation."),
		runId: z
			.string()
			.min(8)
			.max(256)
			.optional()
			.describe("Present only after a measured turn has a run correlation."),
		traceId: z
			.string()
			.min(8)
			.max(256)
			.optional()
			.describe("Present only after a measured turn has a trace correlation."),
		eventId: z
			.uuid()
			.optional()
			.describe("Present only for idempotent client turn measurements."),
		phase: z
			.enum(["ready", "session", "turn"])
			.optional()
			.describe("Present only for performance events."),
		outcome: z
			.enum(["succeeded", "failed", "cancelled"])
			.optional()
			.describe("Present when the measured phase has settled."),
		code: z
			.string()
			.trim()
			.min(1)
			.max(80)
			.regex(/^[a-z0-9_.-]+$/i)
			.optional()
			.describe("Present only for bounded widget error classifications."),
		durationMs: z
			.number()
			.int()
			.min(0)
			.max(300_000)
			.optional()
			.describe("Present only for performance events, never wall-clock time."),
	})
	.strict();
