import * as z from "zod";
import { JsonValueSchema } from "./common";
import { WorkspaceSkillRunsAtSchema } from "./os-workspace-schedules";
import { SensitiveDataLatchSchema } from "./sensitive-data-latch";

export const SkillRunStatusSchema = z.enum([
	"queued",
	"running",
	"paused",
	"completed",
	"failed",
	"canceled",
	"skipped",
]);
export type SkillRunStatus = z.infer<typeof SkillRunStatusSchema>;

/** What started a run: the schedule, a person, an agent or app, or a test. */
export const SkillRunTriggerSchema = z.enum([
	"scheduled",
	"manual",
	"agent",
	"test",
]);
export type SkillRunTrigger = z.infer<typeof SkillRunTriggerSchema>;

const SkillRunRuntimeEnvironmentSchema = z.enum([
	"development",
	"staging",
	"production",
]);

/**
 * Best-effort per-run cost/effort rollup computed from the current execution
 * epoch's durable step evidence at its first terminal observation
 * (completed/failed). Null until that terminal state has been reconciled once.
 */
export const SkillRunCostSummarySchema = z.object({
	schemaVersion: z.literal(1),
	/** Distinct durable steps observed (unique name/count identities in the current epoch). */
	steps: z.number().int().min(0),
	/** Total step attempt records, including first attempts. */
	attempts: z.number().int().min(0),
	/** Attempt records beyond a step's first attempt (attempt > 1). */
	retries: z.number().int().min(0),
	/** Durable MCP tool-call records (calls/** evidence paths). */
	toolCalls: z.number().int().min(0),
	/** Tool-call counts grouped by MCP namespace ("unknown" when unrecorded). */
	toolCallsByNamespace: z.record(z.string(), z.number().int().min(0)),
	/** Sum of recorded step-attempt durations in milliseconds. */
	stepDurationMs: z.number().min(0),
	/** Current-epoch wall-clock completedAt - startedAt in milliseconds (null if unknown). */
	wallMs: z.number().min(0).nullable(),
});
export type SkillRunCostSummary = z.infer<typeof SkillRunCostSummarySchema>;

export const SkillRunSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	skillId: z.string(),
	tediId: z.string(),
	workflowInstanceId: z.string(),
	// Cloudflare reconciliation evidence: the workflow binding namespace this
	// instance was dispatched into.
	runtimeEnvironment: SkillRunRuntimeEnvironmentSchema,
	lastReconciledAt: z
		.string()
		.nullable()
		.optional()
		.describe(
			"When the reconciler last compared the stored row against the Cloudflare Workflows engine. Null until a run has been reconciled once; absent only on projections that predate this field.",
		),
	executionEpoch: z.number().int().min(0).default(0),
	restartRequestedAt: z.string().nullable().optional(),
	workflowRetiredAt: z.string().nullable().optional(),
	status: SkillRunStatusSchema,
	skillRevision: z.number().int().positive().nullable().optional(),
	params: z.record(z.string(), JsonValueSchema).nullable().optional(),
	result: z.unknown().nullable().optional(),
	error: z.string().nullable().optional(),
	capabilityManifest: z
		.record(z.string(), JsonValueSchema)
		.nullable()
		.optional(),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	pausedAt: z.string().nullable().optional(),
	certification: z.boolean().nullable().optional(),
	createdBy: z.string().nullable().optional(),
	workItemId: z.string().nullable().optional(),
	// Populated best-effort at the first terminal (completed/failed)
	// observation; null for in-flight runs and legacy terminal rows that were
	// never re-observed.
	costSummary: SkillRunCostSummarySchema.nullable().optional(),
	// Set once the run read a source marked sensitive. While present the run
	// cannot send data outside the organization or be approved automatically;
	// an owner or admin clears it (clearRunSensitiveDataLatch).
	sensitiveDataLatch: SensitiveDataLatchSchema.nullable().optional(),
	// Live engine snapshot from Cloudflare Workflows (only populated by
	// runWorkflowStatus for in-flight runs). Shape varies by engine version
	// — at minimum has `status` and (when finished) `output` / `error`.
	// Treat as an opaque lifecycle snapshot; step/call evidence comes from the
	// dedicated workflow inspection procedures.
	engine: z.record(z.string(), JsonValueSchema).nullable().optional(),
});
export type SkillRun = z.infer<typeof SkillRunSchema>;

export const SkillRunPastEpochSchema = z.object({
	executionEpoch: z.number().int().min(0),
	status: z.enum(["completed", "failed"]),
	startedAt: z.string().nullable(),
	completedAt: z.string().nullable(),
	error: z.string().nullable(),
	failedStep: z.string().nullable(),
});

export const SkillRunSummarySchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	skillId: z.string(),
	tediId: z.string(),
	workflowInstanceId: z.string(),
	runtimeEnvironment: SkillRunRuntimeEnvironmentSchema,
	lastReconciledAt: z.string().nullable(),
	executionEpoch: z.number().int().min(0).default(0),
	previousEpochs: z.array(SkillRunPastEpochSchema).optional(),
	failedStep: z.string().optional(),
	restartRequestedAt: z.string().nullable().optional(),
	workflowRetiredAt: z.string().nullable().optional(),
	status: SkillRunStatusSchema,
	skillSlug: z.string().nullable().optional(),
	skillRevision: z.number().nullable().optional(),
	params: z
		.record(z.string(), JsonValueSchema)
		.nullable()
		.optional()
		.describe(
			"The parameters the run started with; null when none were stored",
		),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	pausedAt: z.string().nullable().optional(),
	createdBy: z.string().nullable().optional(),
	hasResult: z.boolean().default(false),
	hasError: z.boolean().default(false),
	outcome: z
		.enum(["delivered", "progressed", "blocked", "no_action"])
		.nullable()
		.optional(),
	workItemId: z.string().nullable().optional(),
	trigger: SkillRunTriggerSchema.nullable()
		.optional()
		.describe("What started the run; null when it was not recorded"),
	errorPreview: z
		.string()
		.nullable()
		.optional()
		.describe("The start of the run's error, at most 400 characters"),
	resultSummary: z
		.string()
		.nullable()
		.optional()
		.describe(
			"The summary or message text of the run's result, at most 300 characters",
		),
	testPassed: z
		.boolean()
		.nullable()
		.optional()
		.describe(
			"For a completed run, whether its result reports a passed test; a skill turns on only after a test that does",
		),
});
export type SkillRunSummary = z.infer<typeof SkillRunSummarySchema>;

export const SkillWorkflowRetryCandidateSchema = z.object({
	runId: z.string(),
	tediId: z.string(),
	skillId: z.string(),
	skillSlug: z.string().nullable(),
	status: z.literal("failed"),
	executionEpoch: z.number().int().min(0),
	restartId: z.string().min(1).max(128),
	failedAt: z.string().nullable(),
	error: z.string().nullable(),
});

export const SkillScheduleSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	skillId: z.string(),
	tediId: z.string(),
	cron: z.string(),
	runsAt: WorkspaceSkillRunsAtSchema.optional(),
	params: z.record(z.string(), JsonValueSchema),
	enabled: z.boolean(),
	nextFireAt: z.string(),
	lastFireAt: z.string().nullable().optional(),
	lastRunId: z.string().nullable().optional(),
	lastError: z.string().nullable().optional(),
	lastBudgetBlockedAt: z.string().nullable().optional(),
	lastBudgetBlockedReason: z.string().nullable().optional(),
	lastBudgetResetAt: z.string().nullable().optional(),
	lastBudgetAdmissionClass: z
		.enum(["background", "governed_learning"])
		.nullable()
		.optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type SkillSchedule = z.infer<typeof SkillScheduleSchema>;

const SchedulePersonSchema = z.object({
	userId: z.string(),
	name: z.string(),
});

/** Who hears when a schedule fails: the usual person, and a cover while one is named. */
export const SkillScheduleRecipientsSchema = z.object({
	usual: SchedulePersonSchema.nullable(),
	cover: SchedulePersonSchema.extend({ until: z.iso.datetime() }).nullable(),
});
export type SkillScheduleRecipients = z.infer<
	typeof SkillScheduleRecipientsSchema
>;

/** Compact inline workflow receipts; paths identify the original evidence. */
export const SkillWorkflowTimelineEventSchema = z.object({
	schemaVersion: z.literal(1),
	id: z.string(),
	path: z.string(),
	executionEpoch: z.number().int().nonnegative(),
	kind: z.enum(["step", "mcp", "network", "sleep", "wait", "rollback"]),
	name: z.string(),
	count: z.number().int().nonnegative(),
	attempt: z.number().int().positive().optional(),
	phase: z.enum(["run", "rollback"]).optional(),
	lane: z.string(),
	startedAt: z.string().nullable(),
	endedAt: z.string().nullable(),
	durationMs: z.number().nonnegative().nullable(),
	status: z.string(),
	outcome: z.enum(["pending", "success", "failure"]),
	namespace: z.string().optional(),
	method: z.string().optional(),
	host: z.string().optional(),
	httpStatus: z.number().int().nullable().optional(),
});
export type SkillWorkflowTimelineEvent = z.infer<
	typeof SkillWorkflowTimelineEventSchema
>;

export const SkillWorkflowRunTimelineSchema = z.object({
	run: z.object({
		id: z.string(),
		status: SkillRunStatusSchema,
		startedAt: z.string().nullable(),
		completedAt: z.string().nullable(),
		executionEpoch: z.number().int().nonnegative(),
	}),
	coverage: z.enum(["complete", "partial"]),
	lanes: z.array(
		z.object({ id: z.string(), label: z.string(), kind: z.string() }),
	),
	events: z.array(SkillWorkflowTimelineEventSchema),
	phases: z.array(
		z.object({
			id: z.string(),
			label: z.string(),
			startedAt: z.string().nullable(),
			endedAt: z.string().nullable(),
			calls: z.object({
				ok: z.number().int().nonnegative(),
				failed: z.number().int().nonnegative(),
				pending: z.number().int().nonnegative(),
			}),
		}),
	),
	truncated: z.literal(false),
	warnings: z.array(z.string()),
});
export type SkillWorkflowRunTimeline = z.infer<
	typeof SkillWorkflowRunTimelineSchema
>;
