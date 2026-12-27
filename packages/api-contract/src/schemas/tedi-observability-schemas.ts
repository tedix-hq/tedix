import * as z from "zod";
import { AppDescriptorSchema } from "./app-analytics-schemas";
import {
	ActivityItemSchema,
	DelegationChainSchema,
	IdentityCoverageSchema,
	PrincipalDescriptorSchema,
	SearchedSinceSchema,
	ToolDescriptorSchema,
} from "./execution-drilldown-schemas";

export const ReviewToolSummarySchema = z.object({
	tool: ToolDescriptorSchema,
	count: z.number(),
	errors: z.number(),
});

export const CognitionEvidenceBundleSchema = z.object({
	summary: z.string(),
	retrievedFactIds: z.array(z.string()),
	citedFactIds: z.array(z.string()),
	ignoredFactIds: z.array(z.string()),
	decisionIds: z.array(z.string()),
	latestDecision: z
		.object({
			id: z.string(),
			category: z.string().nullable(),
			outcomeStatus: z.string().nullable(),
			confidence: z.number().nullable(),
			createdAt: z.string().datetime().nullable(),
			completedAt: z.string().datetime().nullable(),
			source: z.enum(["runtime", "rationale_record"]),
		})
		.nullable(),
	retrieval: z.object({
		topK: z.number().nullable(),
		returnedCount: z.number().nullable(),
		vectorEnabled: z.boolean().nullable(),
		vectorMs: z.number().nullable(),
		hydrateFactsMs: z.number().nullable(),
	}),
	graph: z.object({
		status: z.enum(["not_applicable", "not_observed", "observed"]),
		projectedDecisionIds: z.array(z.string()),
		warnings: z.array(z.string()),
	}),
	warnings: z.array(z.string()),
});
export type CognitionEvidenceBundle = z.infer<
	typeof CognitionEvidenceBundleSchema
>;

export const TraceEvidenceSummarySchema = z.object({
	status: z.enum([
		"missing_trace",
		"audit_only",
		"mcp_linked",
		"runtime_linked",
		"cognitive_linked",
		"retrieval_decision_linked",
	]),
	mcpEvents: z.number(),
	runtimeEvents: z.number(),
	cognitiveEvents: z.number(),
	retrievalEvents: z.number(),
	decisionEvents: z.number(),
	retrievedFactCount: z.number(),
	citedFactCount: z.number(),
	ignoredFactCount: z.number(),
	runtimeBackends: z.array(z.string()),
	hasRetrievalDecisionJoin: z.boolean(),
	latestRuntimeAt: z.string().datetime().nullable(),
	latestCognitiveAt: z.string().datetime().nullable(),
	latestRetrievalAt: z.string().datetime().nullable(),
	latestDecisionAt: z.string().datetime().nullable(),
	cloudflare: z.object({
		sampled: z.boolean(),
		traceId: z
			.string()
			.nullable()
			.describe("Cloudflare trace ID, null when the episode was not sampled"),
		spanCount: z.number(),
		serviceNames: z.array(z.string()),
		durationMs: z
			.number()
			.nullable()
			.describe("Sampled Cloudflare trace duration, null when unavailable"),
		errorCount: z.number(),
		traceStartAt: z
			.string()
			.datetime()
			.nullable()
			.describe("Sampled Cloudflare trace start, null when unavailable"),
		traceEndAt: z
			.string()
			.datetime()
			.nullable()
			.describe("Sampled Cloudflare trace end, null when unavailable"),
	}),
	cognition: CognitionEvidenceBundleSchema,
	warnings: z.array(z.string()),
});
export type TraceEvidenceSummary = z.infer<typeof TraceEvidenceSummarySchema>;

export const TraceFreshnessCoverageSchema = z.object({
	status: z.enum(["met", "warning", "breach", "no_data"]),
	targetMaxLagMs: z.number(),
	freshnessRate: z.number(),
	proofGroups: z.number(),
	freshGroups: z.number(),
	staleGroups: z.number(),
	missingProofTimestampGroups: z.number(),
	maxLagMs: z.number().nullable(),
	latestAuditAt: z.string().datetime().nullable(),
	latestProofAt: z.string().datetime().nullable(),
	warnings: z.array(z.string()),
});
export type TraceFreshnessCoverage = z.infer<
	typeof TraceFreshnessCoverageSchema
>;

export const TraceEvidenceCoverageSchema = z.object({
	status: z.enum(["met", "warning", "breach", "no_data"]),
	targetCoverageRate: z.number(),
	proofCoverageRate: z.number(),
	proofLinkedGroups: z.number(),
	auditOnlyGroups: z.number(),
	mcpLinkedGroups: z.number(),
	runtimeLinkedGroups: z.number(),
	cognitiveLinkedGroups: z.number(),
	retrievalDecisionLinkedGroups: z.number(),
	missingTraceGroups: z.number(),
	warnings: z.array(z.string()),
});
export type TraceEvidenceCoverage = z.infer<typeof TraceEvidenceCoverageSchema>;

export const ActivityReviewGroupSchema = z.object({
	id: z.string(),
	title: z.string(),
	summary: z.string(),
	startedAt: z.string(),
	endedAt: z.string(),
	totalEvents: z.number(),
	successfulEvents: z.number(),
	errorEvents: z.number(),
	traceId: z.string().nullable(),
	executionId: z.string().nullable(),
	actor: PrincipalDescriptorSchema,
	subject: PrincipalDescriptorSchema.nullable(),
	agent: PrincipalDescriptorSchema.nullable(),
	attribution: DelegationChainSchema,
	apps: z.array(AppDescriptorSchema),
	topTools: z.array(ReviewToolSummarySchema),
	identityCoverage: IdentityCoverageSchema,
	traceEvidence: TraceEvidenceSummarySchema,
	securityPosture: z.object({
		disposition: z.enum(["executed", "denied", "mixed"]),
		executedEvents: z.number(),
		deniedEvents: z.number(),
		denialReasons: z.array(z.string()),
		mcpMethods: z.array(z.string()),
		riskTiers: z.array(
			z.enum([
				"read",
				"bounded_write",
				"high_impact_write",
				"external_side_effect",
			]),
		),
		unknownRiskEvents: z.number(),
	}),
	evidence: z.object({
		auditEventCount: z.number(),
		payloadsConfigured: z.boolean(),
		source: z.literal("audit_events"),
	}),
});
export type ActivityReviewGroup = z.infer<typeof ActivityReviewGroupSchema>;

export const HumanActivityReviewSchema = z.object({
	windowStart: z.string(),
	windowEnd: z.string(),
	totalEvents: z.number(),
	searchedSince: SearchedSinceSchema,
	groups: z.array(ActivityReviewGroupSchema),
	coverage: z.object({
		totalGroups: z.number(),
		unresolvedActorGroups: z.number(),
		missingSubjectGroups: z.number(),
		unresolvedToolGroups: z.number(),
		securityPosture: z.object({
			executedGroups: z.number(),
			deniedGroups: z.number(),
			mixedGroups: z.number(),
			executedEvents: z.number(),
			deniedEvents: z.number(),
			unknownRiskEvents: z.number(),
			denialReasons: z.array(z.string()),
		}),
		traceEvidence: TraceEvidenceCoverageSchema,
		traceFreshness: TraceFreshnessCoverageSchema,
		warnings: z.array(z.string()),
	}),
});
export type HumanActivityReview = z.infer<typeof HumanActivityReviewSchema>;

const TediObservabilityOutcomeSchema = z.enum([
	"success",
	"failure",
	"warning",
	"unknown",
]);

export const TediObservabilitySnapshotSchema = z.object({
	tediId: z.string().uuid(),
	from: z.string().datetime(),
	to: z.string().datetime(),
	source: z.literal("tenant_d1"),
	truncated: z.boolean(),
	metrics: z.object({
		runtimeEvents: z.number().int().nonnegative(),
		auditEvents: z.number().int().nonnegative(),
		invocations: z.number().int().nonnegative(),
		failedInvocations: z.number().int().nonnegative(),
		traceCount: z.number().int().nonnegative(),
		averageInvocationDurationMs: z
			.number()
			.nonnegative()
			.nullable()
			.describe("Null when no invocation in the window records a duration"),
	}),
	logs: z.array(
		z.object({
			id: z.string(),
			kind: z.string(),
			outcome: TediObservabilityOutcomeSchema,
			runId: z
				.string()
				.nullable()
				.describe("Null for diagnostics emitted outside a runtime run"),
			traceId: z
				.string()
				.nullable()
				.describe("Null when the source runtime event has no trace context"),
			occurredAt: z.string().datetime(),
		}),
	),
	invocations: z.array(
		z.object({
			id: z.string(),
			toolName: z.string(),
			outcome: TediObservabilityOutcomeSchema,
			durationMs: z
				.number()
				.nonnegative()
				.nullable()
				.describe("Null when the runtime did not record invocation duration"),
			runId: z
				.string()
				.nullable()
				.describe("Null for invocations emitted outside a runtime run"),
			traceId: z
				.string()
				.nullable()
				.describe("Null when the source invocation has no trace context"),
			occurredAt: z.string().datetime(),
		}),
	),
	traces: z.array(
		z.object({
			traceId: z.string(),
			firstAt: z.string().datetime(),
			lastAt: z.string().datetime(),
			eventCount: z.number().int().positive(),
			invocationCount: z.number().int().nonnegative(),
			failureCount: z.number().int().nonnegative(),
		}),
	),
	auditEvents: z.array(
		z.object({
			id: z.string(),
			action: z.string(),
			resourceType: z.string(),
			resourceId: z
				.string()
				.nullable()
				.describe("Null for audit actions that target a resource collection"),
			occurredAt: z.string().datetime(),
		}),
	),
	auditReceiptId: z.string().uuid(),
});
export type TediObservabilitySnapshot = z.infer<
	typeof TediObservabilitySnapshotSchema
>;

/** Workflow use requires an exact turn, run, skill, and terminal ledger join. */
export const SkillRetrievalUtilitySchema = z.object({
	tediId: z.string().uuid(),
	from: z.string().datetime(),
	to: z.string().datetime(),
	source: z.literal("tenant_d1"),
	truncated: z.boolean(),
	metrics: z.object({
		injected: z.number().int().nonnegative(),
		verifiedSuccess: z.number().int().nonnegative(),
		verifiedFailure: z.number().int().nonnegative(),
		unknown: z.number().int().nonnegative(),
	}),
	rows: z.array(
		z.object({
			injectionEventId: z
				.string()
				.min(1)
				.describe(
					"Canonical runtime event ID; includes the structured turn run ID.",
				),
			turnRunId: z
				.string()
				.min(1)
				.describe("Structured Tedi run ID in tediId:surface:turnKey form."),
			conversationId: z
				.string()
				.nullable()
				.describe(
					"Null when the canonical injection event has no conversation binding.",
				),
			skillId: z.string().uuid(),
			injectedAt: z.string().datetime(),
			status: z.enum(["unknown", "success", "failure"]),
			skillRunId: z
				.string()
				.uuid()
				.nullable()
				.describe(
					"Null until exact workflow completion and terminal usage prove execution.",
				),
		}),
	),
	auditReceiptId: z.string().uuid(),
});

/**
 * A single tool-call payload row read from R2 SQL (R2 Data Catalog / Iceberg).
 * Flat columns written by the payload Pipeline — the request/response bodies
 * that are too large/contextual for Analytics Engine. `success`/`truncated` are
 * numeric (1/0) as stored; sizes are byte counts.
 */
export const ToolCallPayloadSchema = z.object({
	traceId: z.string(),
	executionId: z.string(),
	appId: z.string(),
	appSlug: z.string(),
	organizationId: z.string(),
	toolName: z.string(),
	eventType: z.string(),
	success: z.number(),
	errorCode: z.string(),
	durationMs: z.number(),
	timestamp: z.string(),
	userId: z.string(),
	tediId: z.string(),
	authType: z.string(),
	inputArgs: z.string(),
	inputBytes: z.number(),
	outputBody: z.string(),
	outputBytes: z.number(),
	truncated: z.number(),
});

export type ToolCallPayload = z.infer<typeof ToolCallPayloadSchema>;

export const ToolCallPayloadsSchema = z.object({
	payloads: z.array(ToolCallPayloadSchema),
	/** false when R2 SQL is not configured in this environment. */
	configured: z.boolean(),
});

/**
 * Everything correlated to one request trace, joined across lanes: the audit
 * events (actor + every inner tool, authoritative) plus the redacted payload
 * bodies from R2 when capture covered the window. (Defined after
 * ToolCallPayloadSchema because it embeds it.)
 */
export const TraceActivitySchema = z.object({
	events: z.array(ActivityItemSchema),
	payloads: z.array(ToolCallPayloadSchema),
	/** R2 payload forensics configured in this environment. */
	payloadsConfigured: z.boolean(),
	searchedSince: SearchedSinceSchema,
});

export type TraceActivity = z.infer<typeof TraceActivitySchema>;
