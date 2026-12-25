import * as z from "zod";
import { SkillRunStatusSchema, SkillScheduleSchema } from "./skill-run-schemas";

export const SkillMoveToTediInputSchema = z.object({
	skillId: z.string().min(1),
	targetTediId: z
		.string()
		.min(1)
		.describe("The tedi that will own the skill and run its schedule"),
	dryRun: z
		.boolean()
		.optional()
		.default(true)
		.describe(
			"Check the move and report what would change without writing. Defaults to true.",
		),
	mode: z
		.enum(["transfer"])
		.optional()
		.default("transfer")
		.describe(
			"transfer: the target becomes the owner and the schedule runs under it; the source keeps no copy",
		),
	reason: z
		.string()
		.trim()
		.max(500)
		.optional()
		.describe("Why the skill moves; kept on the audit event"),
});
export type SkillMoveToTediInput = z.infer<typeof SkillMoveToTediInputSchema>;

export const SkillMoveCheckSchema = z.object({
	id: z.enum([
		"target_tedi",
		"runs_in_flight",
		"tedi_namespace",
		"gateway_access",
		"app_access",
		"personal_resources",
		"source_references",
		"schedule",
	]),
	status: z.enum(["pass", "fail", "warn"]),
	detail: z.string(),
});
export type SkillMoveCheck = z.infer<typeof SkillMoveCheckSchema>;

export const SkillMoveToTediResultSchema = z.object({
	status: z
		.enum(["ready", "blocked", "moved"])
		.describe(
			"ready: a dry run found no blocker; blocked: a check failed and nothing changed; moved: the skill and its schedule now belong to the target",
		),
	dryRun: z.boolean(),
	mode: z.literal("transfer"),
	skill: z.object({
		id: z.string(),
		slug: z.string().nullable(),
		title: z.string(),
		revision: z.number().int(),
		lifecycleState: z.string().nullable(),
	}),
	from: z.object({
		tediId: z.string().nullable(),
		name: z.string().nullable(),
	}),
	to: z.object({ tediId: z.string(), name: z.string(), slug: z.string() }),
	schedule: z.object({
		before: SkillScheduleSchema.nullable(),
		after: SkillScheduleSchema.nullable(),
	}),
	checks: z.array(SkillMoveCheckSchema),
	blockers: z.array(z.string()),
	auditEventId: z.string().nullable(),
	rollback: z
		.object({
			skillId: z.string(),
			targetTediId: z.string(),
			dryRun: z.literal(false),
			mode: z.literal("transfer"),
		})
		.nullable()
		.describe(
			"The move_skill_to_tedi call that reverses this move; null when the skill had no previous owner",
		),
});
export type SkillMoveToTediResult = z.infer<typeof SkillMoveToTediResultSchema>;

export const WORKFLOW_TEDI_TASK_SIGNATURE_CONTEXT = "workflow-tedi-task:v2";
export const SkillWorkflowTediTaskReferenceSchema = z
	.object({
		schemaVersion: z.literal(2),
		organizationId: z.string().min(1).max(512),
		workflowRunId: z.string().min(1).max(512),
		executionEpoch: z.number().int().nonnegative(),
		stepId: z.string().min(1).max(512),
		stepName: z.string().min(1).max(512),
		stepCount: z.number().int().positive(),
		receiptStepCount: z.number().int().positive(),
		attempt: z.number().int().positive(),
		phase: z.enum(["run", "rollback"]),
		ordinal: z.number().int().positive(),
		callId: z.string().min(1).max(512),
		taskId: z.string().min(1).max(512),
		tediId: z.string().min(1).max(512),
		runId: z.string().min(1).max(512),
		signature: z.string().regex(/^[0-9a-f]{64}$/),
		sensitiveOutput: z.boolean(),
	})
	.strict();
export const SkillWorkflowTediTaskSigningPayloadSchema =
	SkillWorkflowTediTaskReferenceSchema.omit({ signature: true });
export type SkillWorkflowTediTaskReference = z.infer<
	typeof SkillWorkflowTediTaskReferenceSchema
>;

export const SkillWorkflowStepTediActivitySchema = z.object({
	status: z.enum(["available", "unavailable", "redacted"]),
	activitySource: z.literal("linked_tedi_run").optional(),
	reason: z.string().optional(),
	task: z
		.object({ id: z.string(), tediId: z.string(), runId: z.string() })
		.optional(),
	runStatus: z
		.enum(["working", "input_required", "completed", "failed", "cancelled"])
		.optional(),
	actions: z.array(
		z.object({
			id: z.string(),
			kind: z.enum([
				"tool.started",
				"tool.completed",
				"tool.failed",
				"subagent.started",
				"subagent.completed",
				"subagent.failed",
			]),
			createdAt: z.string(),
			toolCallId: z.string().optional(),
			toolName: z.string().optional(),
			childRunId: z.string().optional(),
			targetTediId: z.string().optional(),
		}),
	),
	finalResult: z.object({
		status: z.enum(["available", "unavailable", "redacted"]),
		messageId: z.string().optional(),
		content: z.string().optional(),
		truncated: z.boolean().optional(),
	}),
	truncated: z.boolean(),
});

export const SkillWorkflowConnectionRecoverySchema = z
	.object({
		schemaVersion: z.literal(1),
		status: z.enum(["waiting", "resolved"]),
		eventType: z.string().regex(/^connection_recovery_[0-9a-f]{24}$/),
		executionEpoch: z.number().int().min(0),
		stepName: z.string().min(1),
		logicalCount: z.number().int().min(1),
		namespace: z.string().min(1),
		method: z.string().min(1),
		requestDigest: z.string().regex(/^[0-9a-f]{64}$/),
		recovery: z
			.object({
				providerId: z.string().min(1).max(200),
				connectionInstanceId: z.uuid(),
				scope: z.enum(["tenant", "user"]),
				scopes: z.array(z.string().min(1).max(300)).max(50),
			})
			.strict(),
	})
	.strict();

/** The parked tool call a workflow wait stands for. */
export const SkillWorkflowToolApprovalSchema = z.object({
	approvalRequestId: z.uuid(),
	namespace: z.string().min(1),
	method: z.string().min(1),
});

export const SkillWorkflowStepAuthorMetadataSchema = z
	.object({
		purpose: z.string().min(1).max(500).optional(),
		inputs: z
			.array(
				z
					.object({
						name: z.string().min(1).max(200).optional(),
						source: z.string().min(1).max(500),
						sourceRevision: z.string().min(1).max(200).optional(),
					})
					.strict(),
			)
			.min(1)
			.max(20)
			.optional(),
		usedNext: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
	})
	.strict()
	.refine(
		(value) =>
			value.purpose !== undefined ||
			value.inputs !== undefined ||
			value.usedNext !== undefined,
		{ message: "At least one author metadata field is required" },
	);
export type SkillWorkflowStepAuthorMetadata = z.infer<
	typeof SkillWorkflowStepAuthorMetadataSchema
>;

export const SkillWorkflowStepSchema = z.object({
	path: z.string(),
	name: z.string(),
	count: z.number().int().min(1),
	executionEpoch: z.number().int().min(0).default(0),
	stepId: z.string().nullable().optional(),
	kind: z.enum([
		"attempt",
		"rollback",
		"tool_call",
		"sleep",
		"sleep_until",
		"wait_for_event",
		"other",
	]),
	attempt: z.number().int().min(1).nullable().optional(),
	ordinal: z.number().int().min(1).nullable().optional(),
	outcome: z.enum(["pending", "success", "failure"]),
	status: z
		.enum(["started", "succeeded", "failed", "waiting", "resolved"])
		.nullable()
		.optional(),
	durationMs: z.number().min(0).nullable().optional(),
	retryable: z.boolean().nullable().optional(),
	sensitiveOutput: z.boolean().nullable().optional(),
	outputArtifactPath: z.string().nullable().optional(),
	error: z.unknown().nullable().optional(),
	authorMetadata: SkillWorkflowStepAuthorMetadataSchema.optional(),
	provenance: z.literal("step_artifact"),
	mimeType: z.string(),
	sizeBytes: z.number().int().min(0),
	createdAt: z.string().nullable().optional(),
	data: z.unknown().nullable().optional(),
	// Present when `kind` is `tool_call`. Keep these fields on the base step
	// projection because run inspection intentionally includes tool calls in its
	// unified step timeline as well as in the dedicated `toolCalls` collection.
	phase: z.string().nullable().optional(),
	namespace: z.string().nullable().optional(),
	method: z.string().nullable().optional(),
	callId: z.string().nullable().optional(),
	idempotencyKey: z.string().nullable().optional(),
	idempotencyRequested: z.boolean().nullable().optional(),
	providerConfirmation: z.string().nullable().optional(),
	connectionRecovery: SkillWorkflowConnectionRecoverySchema.optional(),
	toolApproval: SkillWorkflowToolApprovalSchema.optional(),
});
export type SkillWorkflowStep = z.infer<typeof SkillWorkflowStepSchema>;

export const SkillWorkflowToolCallSchema = SkillWorkflowStepSchema.extend({
	kind: z.literal("tool_call"),
	phase: z.string().nullable().optional(),
	namespace: z.string().nullable().optional(),
	method: z.string().nullable().optional(),
	callId: z.string().nullable().optional(),
	idempotencyKey: z.string().nullable().optional(),
	idempotencyRequested: z.boolean().nullable().optional(),
	providerConfirmation: z.string().nullable().optional(),
});
export type SkillWorkflowToolCall = z.infer<typeof SkillWorkflowToolCallSchema>;

/**
 * A revision observed on an executed workflow run. This is intentionally not
 * presented as the complete skill edit history: unexecuted edits have no run
 * snapshot and therefore do not appear here.
 */
const SkillWorkflowRuntimeProvenanceSchema = z.object({
	workerVersionId: z.string().nullable(),
	workerVersionTag: z.string().nullable(),
	workerVersionTimestamp: z.string().nullable(),
	executionCompatibilityHash: z.string().nullable(),
	dispatchShimVersion: z.string().nullable(),
	compatibilityDate: z.string().nullable(),
	dynamicWorkflowsVersion: z.string().nullable(),
	loaderConfigHash: z.string().nullable(),
	tenantCpuMs: z.number().int().min(0).nullable(),
	tenantSubRequests: z.number().int().min(0).nullable(),
});

export const SkillWorkflowRuntimeVariantSchema =
	SkillWorkflowRuntimeProvenanceSchema.extend({
		runId: z.string(),
		executionEpoch: z.number().int().min(0),
		observation: z.enum(["executed", "compatible", "blocked"]),
		manifestPath: z.string(),
		observedAt: z.string().nullable(),
	});
export type SkillWorkflowRuntimeVariant = z.infer<
	typeof SkillWorkflowRuntimeVariantSchema
>;

export const SkillWorkflowRevisionSchema = z
	.object({
		runId: z.string(),
		skillId: z.string(),
		tediId: z.string(),
		skillSlug: z.string().nullable().optional(),
		revision: z.number().int().nullable().optional(),
		status: SkillRunStatusSchema,
		observedAt: z.string().nullable().optional(),
		observedRunCount: z.number().int().min(1),
		firstObservedAt: z.string().nullable(),
		lastObservedAt: z.string().nullable(),
		completedCount: z.number().int().min(0),
		failedCount: z.number().int().min(0),
		canceledCount: z.number().int().min(0),
		workflowSourceSha256: z.string().nullable(),
		skillDocSha256: z.string().nullable(),
		runtimeVariants: z.array(SkillWorkflowRuntimeVariantSchema),
		runtimeDriftObserved: z.boolean(),
		runtimeDriftBlocked: z.boolean(),
	})
	.extend(SkillWorkflowRuntimeProvenanceSchema.shape);
export type SkillWorkflowRevision = z.infer<typeof SkillWorkflowRevisionSchema>;

export const SkillWorkflowArtifactSummarySchema = z.object({
	path: z.string(),
	mimeType: z.string(),
	sizeBytes: z.number().int().min(0),
	outcome: z.enum(["pending", "success", "failure"]),
	attempt: z.number().int().min(1),
	storage: z.enum(["inline", "r2"]),
	createdAt: z.string().nullable().optional(),
	/**
	 * Hex SHA-256 of the stored artifact bytes — re-hash the content and compare
	 * to prove the evidence was not altered. Null for artifacts written before
	 * content-addressing.
	 */
	sha256: z.string().nullable().optional(),
});
export type SkillWorkflowArtifactSummary = z.infer<
	typeof SkillWorkflowArtifactSummarySchema
>;

export const SkillRetrievalOutcomesSchema = z.object({
	succeeded: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	unknown: z.number().int().nonnegative(),
	truncated: z.boolean(),
});

export const SkillWorkflowReliabilitySchema = z.object({
	scope: z.object({
		skillId: z.string().nullable(),
		tediId: z.string().nullable(),
	}),
	runCount: z.number().int().min(0),
	completedCount: z.number().int().min(0),
	failedCount: z.number().int().min(0),
	canceledCount: z.number().int().min(0),
	activeCount: z.number().int().min(0),
	/** Outcome-aware success: actual terminal status matched the pinned policy. */
	successRate: z.number().min(0).max(1).nullable(),
	/** Raw completed / terminal ratio, independent of expected-outcome policy. */
	completionRate: z.number().min(0).max(1).nullable(),
	expectedOutcomes: z.object({
		evaluatedCount: z.number().int().min(0),
		matchedCount: z.number().int().min(0),
		unexpectedCount: z.number().int().min(0),
		expectedCompletedCount: z.number().int().min(0),
		expectedFailedCount: z.number().int().min(0),
		expectedCanceledCount: z.number().int().min(0),
		unexpectedRuns: z.array(
			z.object({
				runId: z.string(),
				expected: z.enum(["completed", "failed", "canceled"]),
				actual: z.enum(["completed", "failed", "canceled"]),
			}),
		),
	}),
	averageDurationMs: z.number().min(0).nullable(),
	retryAttemptCount: z.number().int().min(0),
	rollbackCount: z.number().int().min(0),
	toolCallCount: z.number().int().min(0),
	failedSteps: z.array(
		z.object({
			name: z.string(),
			count: z.number().int().min(1),
			failures: z.number().int().min(1),
		}),
	),
	warnings: z.array(z.string()),
});
export type SkillWorkflowReliability = z.infer<
	typeof SkillWorkflowReliabilitySchema
>;
