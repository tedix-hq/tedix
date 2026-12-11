/**
 * Cognitive Stack Zod Schemas
 * Validation schemas for knowledge entries, skill entries, and muscle memory.
 */

import * as z from "zod";
import { MUSCLE_KIND, MUSCLE_ORIGIN } from "../constants/enums";
import { JsonValueSchema } from "./common";
import { SensitiveDataLatchSchema } from "./sensitive-data-latch";

// =============================================================================
// ENUM SCHEMAS
// =============================================================================

export const KnowledgeEntryTypeSchema = z.enum([
	"insight",
	"pattern",
	"anti_pattern",
	"convention",
	"opinion",
	"decision",
]);
export type KnowledgeEntryType = z.infer<typeof KnowledgeEntryTypeSchema>;

export const CognitiveVisibilitySchema = z.enum(["private", "shared", "org"]);
export type CognitiveVisibility = z.infer<typeof CognitiveVisibilitySchema>;

export const MuscleMemoryKindSchema = z.enum(MUSCLE_KIND);
export type MuscleMemoryKind = z.infer<typeof MuscleMemoryKindSchema>;

export const MuscleMemoryOriginSchema = z.enum(MUSCLE_ORIGIN);
export type MuscleMemoryOrigin = z.infer<typeof MuscleMemoryOriginSchema>;

export const SkillLifecycleStateSchema = z.enum([
	"draft",
	"active",
	"proven",
	"crystallized",
	"stale",
	"archived",
]);
export type SkillLifecycleState = z.infer<typeof SkillLifecycleStateSchema>;

export const FACTORY_LANE_GATHER_TOOLS = [
	"work_items_list",
	"work_item_get",
	"get_work_graph_health",
	"get_org_graph_health",
	"list_work_item_sources",
	"get_work_item_readiness",
	"list_work_item_attempts",
	"list_work_evidence",
	"list_work_item_events",
	"conversations_list",
	"list_learning_interactions",
	"get_learning_feedback_summary",
	"list_learning_improvements",
	"memory_search",
	"memory_health",
	"get_rationale_chain",
	"get_tedi_runtime_status",
] as const;

export const FactoryLaneGatherStepSchema = z.object({
	name: z
		.string()
		.min(1)
		.max(80)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.describe("Stable step name used in the durable workflow ledger"),
	tool: z
		.enum(FACTORY_LANE_GATHER_TOOLS)
		.describe(
			"Platform-reviewed read-only tedi tool called by this gather step",
		),
	args: z.record(z.string(), JsonValueSchema).default({}),
});

export const FactoryLaneTemplateParamsSchema = z.object({
	ownerTediId: z.string().min(1),
	gatherSteps: z
		.array(FactoryLaneGatherStepSchema)
		.min(1)
		.max(20)
		.superRefine((steps, context) => {
			const seen = new Set<string>();
			for (const [index, step] of steps.entries()) {
				if (!seen.has(step.name)) {
					seen.add(step.name);
					continue;
				}
				context.addIssue({
					code: "custom",
					message: "gather step names must be unique",
					path: [index, "name"],
				});
			}
			if (
				!steps.some(
					(step) =>
						step.tool === "work_items_list" &&
						z.uuid().safeParse(step.args.projectId).success,
				)
			) {
				context.addIssue({
					code: "custom",
					message:
						"factory-lane requires a work_items_list gather step with a UUID args.projectId",
				});
			}
		}),
	prompt: z.string().min(1).max(20_000),
	cycleKey: z.string().min(1).max(160),
	maxProposals: z.number().int().min(0).max(50),
});
export type FactoryLaneTemplateParams = z.infer<
	typeof FactoryLaneTemplateParamsSchema
>;

/**
 * Pace-layer classification (WS6): strategic role drives governance rigor.
 * Auto-derived from lifecycle at write time (draft/stale/archived →
 * innovation, active/proven → differentiation, crystallized → record);
 * manual override only via the human/operator force path.
 */
export const SkillPaceLayerSchema = z.enum([
	"innovation",
	"differentiation",
	"record",
]);
export type SkillPaceLayer = z.infer<typeof SkillPaceLayerSchema>;

/**
 * Optional catalog-only hierarchy. It deliberately excludes the skill slug:
 * moving a skill does not change its SEP-2640 resource identity.
 */
export const SkillFolderPathSchema = z
	.string()
	.min(1)
	.max(255)
	.regex(
		/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/,
		"Folder paths must be slash-separated lowercase kebab-case segments",
	);
export type SkillFolderPath = z.infer<typeof SkillFolderPathSchema>;

// =============================================================================
// OBJECT SCHEMAS
// =============================================================================

export const KnowledgeEntrySchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	title: z.string(),
	content: z.string(),
	entryType: KnowledgeEntryTypeSchema,
	sourceFactIds: z.array(z.string()).nullable().optional(),
	sourceCount: z.number(),
	confidence: z.number(),
	revision: z.number(),
	revisionReasoning: z.string().nullable().optional(),
	supersedesId: z.string().nullable().optional(),
	visibility: CognitiveVisibilitySchema,
	tags: z.array(z.string()).nullable().optional(),
	lastValidatedAt: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type KnowledgeEntry = z.infer<typeof KnowledgeEntrySchema>;

export const SkillPreconditionsSchema = z.object({
	requires: z.array(z.string()).optional(),
	notWhen: z.array(z.string()).optional(),
	validUntil: z.string().optional(),
	staleSince: z.string().optional(),
});
export type SkillPreconditions = z.infer<typeof SkillPreconditionsSchema>;

/** One declared use of a skill: who depends on it, in plain words. */
export const SkillUserSchema = z.object({
	key: z.string(),
	kind: z.enum([
		"local_runner",
		"schedule",
		"factory",
		"workspace",
		"owner_tedi",
	]),
	label: z.string(),
	factorySlug: z.string().nullable().optional(),
	/** Stored cron expression for `kind: "schedule"`; technical detail. */
	cron: z.string().nullable().optional(),
	lastSeenAt: z.string().nullable(),
	blocksArchive: z.boolean(),
});
export type SkillUser = z.infer<typeof SkillUserSchema>;

const SKILL_USED_BY_NOTE =
	"Who depends on this skill, declared by the users themselves. A skill read as plain rules leaves no run history, so check this list, not lastUsedAt or run counts, before calling a skill unused.";
export const SkillUsedBySchema = z
	.array(SkillUserSchema)
	.optional()
	.describe(SKILL_USED_BY_NOTE);

export const SkillEntrySchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string().nullable().optional(),
	/**
	 * Provenance: the tedi that PROPOSED this entry (disposer separation).
	 * The DB column rides every skill_entries row the listing endpoints return
	 * verbatim, and the MCP edge validates structuredContent against this schema
	 * with additionalProperties:false — an unlisted column here hard-fails the
	 * whole tool call (this one broke list_skills_by_org/find_skills live).
	 */
	proposedByTediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	title: z.string(),
	slug: z.string().nullable().optional(),
	folderPath: SkillFolderPathSchema.nullable().optional(),
	description: z.string().nullable().optional(),
	content: z.string(),
	/** Optional supporting files for folder-style skills (SEP-2640 directory model). */
	files: z.record(z.string(), z.string()).nullable().optional(),
	inputSchema: z.record(z.string(), JsonValueSchema).nullable().optional(),
	successCount: z.number(),
	failureCount: z.number(),
	lastUsedAt: z
		.string()
		.nullable()
		.optional()
		.describe(
			"When the skill last ran. Reading its text is not counted, so an old or empty value does not mean the skill is unused: read the skill and check usedBy before archiving it.",
		),
	avgDurationMs: z.number().nullable().optional(),
	revision: z.number(),
	revisionReasoning: z.string().nullable().optional(),
	supersedesId: z.string().nullable().optional(),
	sourceSkillId: z.string().nullable().optional(),
	sourceRevision: z.number().nullable().optional(),
	improvementAdoption: z
		.object({
			activatedIntoRevision: z.number().int().positive(),
			certificationRunId: z.string().nullable(),
			adoptedAt: z.string().nullable(),
			reason: z.string().nullable(),
		})
		.nullable()
		.optional(),
	visibility: CognitiveVisibilitySchema,
	agentSkillsFormat: z.string().nullable().optional(),
	r2Path: z.string().nullable().optional(),
	appId: z.string().nullable().optional(),
	toolIds: z.array(z.string()).nullable().optional(),
	/** Executable-skill MCP namespace → app id, derived on every content write. */
	mcpAppBindings: z.record(z.string(), z.string()).nullable().optional(),
	/**
	 * Code Mode namespaces or `namespace.tool` callables named by the SKILL.md
	 * frontmatter `tools` key. Read from `content` when listing, never stored,
	 * so summary listings keep it after `content` is truncated.
	 */
	tools: z.array(z.string()).optional(),
	summary: z.string().nullable().optional(),
	tags: z.array(z.string()).nullable().optional(),
	audience: z.array(z.string()).nullable().optional(),
	preconditions: SkillPreconditionsSchema.nullable().optional(),
	lifecycleState: SkillLifecycleStateSchema.nullable().optional(),
	/** Crystallized skill recorded a failure — flagged for human review. */
	/** What the skill was when it was archived; null outside the archive. */
	archivedFrom: z
		.object({
			lifecycleState: z.enum([
				"draft",
				"active",
				"proven",
				"crystallized",
				"stale",
			]),
			revision: z.number().int(),
			content: z.string().optional(),
			paceLayer: SkillPaceLayerSchema.optional(),
		})
		.nullable()
		.optional(),
	reviewFlaggedAt: z.string().nullable().optional(),
	reviewFlagReason: z.string().nullable().optional(),
	/** Pace layer — auto-derived from lifecycle and always persisted. */
	paceLayer: SkillPaceLayerSchema,
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type SkillEntry = z.infer<typeof SkillEntrySchema>;

export const SkillSummarySchema = z.object({
	id: z.string(),
	title: z.string(),
	slug: z.string().nullable().optional(),
	summary: z.string().nullable().optional(),
	description: z.string().nullable().optional(),
	tags: z.array(z.string()).nullable().optional(),
	toolIds: z.array(z.string()).nullable().optional(),
	successCount: z.number(),
	revision: z.number(),
	audience: z.array(z.string()).nullable().optional(),
	appId: z.string().nullable().optional(),
	r2Path: z.string().nullable().optional(),
	lifecycleState: SkillLifecycleStateSchema.nullable().optional(),
	paceLayer: SkillPaceLayerSchema,
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const SkillPromotionCandidateSchema = SkillSummarySchema.extend({
	tediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	failureCount: z.number(),
	lastUsedAt: z.string().nullable().optional(),
	avgDurationMs: z.number().nullable().optional(),
	visibility: CognitiveVisibilitySchema,
	preconditions: SkillPreconditionsSchema.nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
/** Approval action type for "keep this flow draft as a skill". */
export const SKILL_DRAFT_PROMOTION_ACTION = "skill_draft_promotion";
/** Completed runs a flow draft needs before its owners can be asked. */
export const SKILL_DRAFT_PROMOTION_MIN_RUNS = 3;

export const RequestSkillDraftPromotionInputSchema = z.object({
	skillId: z.string().min(1),
	tediId: z.string().optional(),
	reason: z.string().trim().max(2000).optional(),
});

export const SkillDraftPromotionRequestSchema = z.object({
	approvalRequestId: z.string(),
	skillId: z.string(),
	status: z.string(),
	/** False when an earlier call already opened this request. */
	created: z.boolean(),
	completedRuns: z.number().int().min(0),
	runIds: z.array(z.string()),
	expiresAt: z.string(),
});
const SkillPortfolioLayerStatSchema = z.object({
	count: z.number().int().min(0),
	/** Share of the non-archived portfolio (0 when empty). */
	share: z.number().min(0).max(1),
	healthyShare: z.number().min(0).max(1),
	/** share − healthyShare; positive = over-weighted vs the envelope. */
	deviation: z.number().min(-1).max(1),
});

/**
 * Pace-layer portfolio balance (WS6): layer distribution vs the ~75/20/5
 * healthy envelope (record/differentiation/innovation), with a mechanical
 * stagnation flag — all-innovation = churn without compounding, all-record =
 * rigidity without learning.
 */
export const SkillPortfolioBalanceSchema = z.object({
	totalSkills: z.number().int().min(0),
	layers: z.object({
		innovation: SkillPortfolioLayerStatSchema,
		differentiation: SkillPortfolioLayerStatSchema,
		record: SkillPortfolioLayerStatSchema,
	}),
	healthyEnvelope: z.object({
		innovation: z.number(),
		differentiation: z.number(),
		record: z.number(),
	}),
	stagnation: z.boolean(),
	stagnationKind: z.enum(["all_innovation", "all_record"]).nullable(),
});
export type SkillPortfolioBalance = z.infer<typeof SkillPortfolioBalanceSchema>;

export const SkillRunStatusSchema = z.enum([
	"queued",
	"running",
	"paused",
	"completed",
	"failed",
	"canceled",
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
export type SkillRunRuntimeEnvironment = z.infer<
	typeof SkillRunRuntimeEnvironmentSchema
>;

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
export type SkillWorkflowRetryCandidate = z.infer<
	typeof SkillWorkflowRetryCandidateSchema
>;

export const SkillScheduleSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	skillId: z.string(),
	tediId: z.string(),
	cron: z.string(),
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

export const MuscleMemorySchema = z.object({
	id: z.string(),
	tediId: z.string(),
	organizationId: z.string(),
	kind: MuscleMemoryKindSchema,
	name: z.string(),
	description: z.string().nullable().optional(),
	r2Path: z.string().nullable().optional(),
	usageCount: z.number(),
	successCount: z.number(),
	failureCount: z.number(),
	lastUsedAt: z.string().nullable().optional(),
	origin: MuscleMemoryOriginSchema,
	version: z.number().default(1),
	sourceSkillId: z.string().nullable().optional(),
	codeModule: z.string().nullable().optional(),
	allowedNamespaces: z.array(z.string()).nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type MuscleMemory = z.infer<typeof MuscleMemorySchema>;

export const WorkspaceSkillDraftTargetSchema = z
	.object({
		workspaceId: z.string().uuid(),
		resourceId: z.string().uuid(),
	})
	.strict();

export const WorkspaceSkillDraftGrantReadInputSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		memberId: z.string().min(1).optional(),
	}).strict();

export const WorkspaceSkillDraftGrantSchema = z.object({
	memberId: z.string(),
	workspaceId: z.string().uuid(),
	resourceId: z.string().uuid(),
	skillId: z.string(),
	enabled: z.boolean(),
	expiresAt: z.string().datetime(),
});

export const WorkspaceSkillDraftGrantInputSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		memberId: z.string().min(1),
		enabled: z.boolean(),
		expiresAt: z.string().datetime(),
	}).strict();

export const WorkspaceSkillDraftInputSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		requestId: z.string().uuid(),
		expectedSourceRevision: z.number().int().min(1),
		content: z.string().min(1).max(200_000),
		files: z.record(z.string(), z.string().max(500_000)).optional(),
		reason: z.string().min(8).max(2000),
	}).strict();

export const WorkspaceSkillDraftResultSchema = z.object({
	proposal: z.object({
		id: z.string().uuid(),
		memberId: z.string(),
		skillId: z.string(),
		sourceRevision: z.number().int(),
		baseContent: z.string(),
		baseFiles: z.record(z.string(), z.string()).nullable(),
		content: z.string(),
		files: z.record(z.string(), z.string()).nullable(),
		reason: z.string(),
		createdAt: z.string(),
		status: z.enum(["pending", "withdrawn"]),
		withdrawnAt: z.string().nullable(),
	}),
	workspaceId: z.string().uuid(),
	resourceId: z.string().uuid(),
	humanActivationRequired: z.literal(true),
	canWithdraw: z.boolean(),
});

export const WorkspaceSkillDraftProposalRefSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		proposalId: z.string().uuid(),
	}).strict();
export const WorkspaceSkillDraftListSchema = z.object({
	proposals: z.array(
		z.object({
			id: z.string().uuid(),
			memberId: z.string(),
			sourceRevision: z.number().int(),
			reason: z.string(),
			createdAt: z.string(),
			status: z.enum(["pending", "withdrawn"]),
		}),
	),
});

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
