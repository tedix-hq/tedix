import {
	SkillReportDeliverySchema,
	WorkspaceSkillRunsAtSchema,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import * as z from "zod";
import {
	skillInputSchemaField,
	skillWorkshopChangeValue,
} from "@tedix/api-contract/contracts/cognitive";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import { FactoryLaneTemplateParamsSchema } from "@tedix/api-contract/schemas/factory-lane-template";
import {
	SkillEntrySchema,
	withoutSkillDoc,
} from "@tedix/api-contract/schemas/cognitive";
import {
	SkillFolderPathSchema,
	SkillLifecycleStateSchema,
	SkillPaceLayerSchema,
	SkillPreconditionsSchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import { SkillRunStatusSchema } from "@tedix/api-contract/schemas/skill-run-schemas";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";

const WORKFLOW_INPUT_MAX_BYTES = 64 * 1024;

export const SkillWorkflowInputDataSchema = z
	.record(z.string(), JsonValueSchema)
	.refine((value) => {
		try {
			const json = JSON.stringify(value);
			return (
				json !== undefined &&
				new TextEncoder().encode(json).byteLength <= WORKFLOW_INPUT_MAX_BYTES
			);
		} catch {
			return false;
		}
	}, `Must serialize to JSON within ${WORKFLOW_INPUT_MAX_BYTES} UTF-8 bytes`);

/**
 * One structured finding from the write-time skill validation gate
 * (`validateSkillInput`). Errors reject the write via BAD_REQUEST; warnings
 * are non-blocking and surfaced in record/improve/validate responses.
 */
export const SkillValidationIssueSchema = z.object({
	code: z.string(),
	message: z.string(),
	path: z.string().optional(),
	missingTools: z
		.array(z.string())
		.optional()
		.describe("Tools the skill names that its app no longer has"),
});

export const SkillMutationWarningsSchema = z
	.array(SkillValidationIssueSchema)
	.optional()
	.describe(
		"Non-blocking write-time lint findings (validate mode did not reject the write)",
	);

export const SkillRecordInputSchema = z.object({
	title: z
		.string()
		.default("")
		.describe("Skill title. Optional when template is factory-lane."),
	slug: z
		.string()
		.min(1)
		.max(160)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.optional()
		.describe(
			"Explicit canonical skill slug. When omitted, the slug is minted from title.",
		),
	template: z
		.literal("factory-lane")
		.optional()
		.describe("Render a versioned Tedix-owned factory lane skill."),
	params: FactoryLaneTemplateParamsSchema.optional().describe(
		"Parameters for template: factory-lane.",
	),
	folderPath: SkillFolderPathSchema.optional().describe(
		"Optional catalog folder path. This is organizational metadata and never changes the skill slug or skill:// URI.",
	),
	description: z.string().optional(),
	sourceSkillId: z
		.string()
		.optional()
		.describe(
			"Lineage: canonical skill this entry is derived/copied from (cross-org copies should stamp this so fleet drift is enumerable)",
		),
	sourceRevision: z
		.number()
		.optional()
		.describe("Lineage: the source skill's revision at copy time"),
	content: z
		.string()
		.default("")
		.describe(
			"Full procedure markdown. Optional when template is factory-lane.",
		),
	files: withoutSkillDoc(z.record(z.string(), z.string()))
		.optional()
		.describe("Supporting files (path → content) for folder-style skills"),
	domain: z.string().optional().describe("Domain name (defaults to general)"),
	tediId: z.string().optional(),
	inputSchema: skillInputSchemaField,
	visibility: CognitiveVisibilitySchema.optional(),
	agentSkillsFormat: z.string().optional(),
	r2Path: z.string().optional(),
	appId: z.string().optional(),
	appSlug: z
		.string()
		.optional()
		.describe(
			"Human-friendly app slug — used to resolve appId for toolSlugs scope",
		),
	toolIds: z.union([z.array(z.string()), z.string()]).optional(),
	toolSlugs: z
		.array(z.string())
		.optional()
		.describe(
			"Human-friendly tool slugs (matches app_tools.tool_id). Resolved server-side to UUIDs and merged with toolIds. Requires appId or appSlug for resolution scope.",
		),
	summary: z.string().optional(),
	tags: z.union([z.array(z.string()), z.string()]).optional(),
	audience: z.array(z.string()).optional(),
	preconditions: SkillPreconditionsSchema.optional(),
	lifecycleState: SkillLifecycleStateSchema.optional().describe(
		"New skills must start as draft. Non-draft creation is rejected; use verified execution or an explicit human/operator promotion path.",
	),
	validate: z
		.enum(["error", "warn", "skip"])
		.optional()
		.default("error")
		.describe(
			"Validation gate: error throws on issues, warn logs and proceeds, skip bypasses validation",
		),
	force: z
		.boolean()
		.optional()
		.describe(
			"Bypass the near-duplicate gate. Creation is refused when an existing skill has an equivalent title — prefer improve_skills. Set force only for a genuinely distinct procedure.",
		),
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The Workspace this skill runs for, such as the Workspace of the current conversation. The new skill is linked to it, so the Workspace's Resources list the skill with its schedule and runs",
		),
});

export const SkillChatProposalInputSchema = z.object({
	messages: z
		.array(
			z.object({
				role: z.enum(["user", "assistant"]),
				content: z.string().min(1).max(4_000),
			}),
		)
		.min(1)
		.max(40)
		.describe("The chat messages to suggest a repeatable task from"),
});

export const SkillChatProposalSchema = z.object({
	title: z.string().describe("Short name of the task"),
	summary: z.string().describe("One sentence on what the task produces"),
	steps: z.array(z.string()).describe("Steps to repeat, without chat values"),
	inputs: z
		.array(
			z.object({
				label: z.string().describe("For example Month, Customer or File"),
				kind: z.enum(["text", "file"]),
				description: z.string().describe("What to give, without chat values"),
				valueInChat: z
					.string()
					.describe("The value this chat used; shown to its owner only"),
			}),
		)
		.describe("What changes each time the task is run"),
});

/**
 * P5 decision hygiene: Klein-2007 premortem note required when a promotion
 * enters the record pace layer (crystallized) or mutates record-layer
 * content. Exported so MCP/aggregate surfaces can derive the exact shape.
 */
export const SkillPremortemSchema = z.object({
	failureModes: z
		.array(z.string().min(8).max(2000))
		.min(2)
		.max(12)
		.describe(
			"Premortem (Klein 2007): assume this promoted skill failed in 30 days — list at least two distinct ways it failed",
		),
	rollback: z
		.string()
		.min(8)
		.max(4000)
		.describe("How this promotion is rolled back when a failure mode fires"),
});

export const SkillPremortemGateShape = {
	premortem: SkillPremortemSchema.optional(),
	skipPremortemReason: z
		.string()
		.min(8)
		.max(2000)
		.optional()
		.describe(
			"Operator-only premortem waiver (signed-in human or operator API key), logged into revisionReasoning; agent callers cannot skip",
		),
} as const;

export const SkillImportConflictSchema = z.object({
	code: z.literal("SKILL_ALREADY_EXISTS"),
	id: z.string(),
	title: z.string(),
	revision: z.number().int().positive(),
	requiresPremortem: z.boolean(),
});

export const SkillSavedVersionSchema = z.object({
	revision: z.number().int().positive(),
	revisionReasoning: z.string().nullable(),
	savedAt: z.string().nullable(),
	hasWorkflow: z.boolean(),
});

export const SkillSavedVersionSourceSchema = z.object({
	content: z.string(),
	files: z.record(z.string(), z.string()).nullable(),
});

export const SkillImproveInputSchema = z.object({
	id: z.string(),
	expectedRevision: z.number().int().positive().optional(),
	tediId: z
		.string()
		.optional()
		.describe(
			"Attach an owning tedi to a tedi-less skill (required before the skill can own a native schedule). ATTACH-ONLY: changing an existing owner is rejected — ownership transfer is an authority change and needs a deliberate surface, not an edit field.",
		),
	slug: z
		.string()
		.min(1)
		.max(160)
		.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
		.optional()
		.describe(
			"Immutable canonical SEP-2640 slug. It may be repeated unchanged by older clients, but renaming is rejected; use skills.move for catalog organization.",
		),
	title: z.string().optional(),
	content: z.string().optional(),
	files: withoutSkillDoc(z.record(z.string(), z.string()))
		.optional()
		.describe(
			"Supporting files (path → content) for folder-style skills. Full overwrite — caller sends the entire desired files map.",
		),
	description: z.string().optional(),
	domain: z.string().optional(),
	visibility: CognitiveVisibilitySchema.optional(),
	revisionReasoning: z.string().optional(),
	inputSchema: skillInputSchemaField,
	agentSkillsFormat: z.string().optional(),
	appId: z.string().optional(),
	appSlug: z
		.string()
		.optional()
		.describe(
			"Human-friendly app slug — used to resolve appId for toolSlugs scope",
		),
	toolIds: z.union([z.array(z.string()), z.string()]).optional(),
	toolSlugs: z
		.array(z.string())
		.optional()
		.describe(
			"Human-friendly tool slugs (matches app_tools.tool_id). Resolved server-side to UUIDs and merged with toolIds. Requires appId or appSlug for resolution scope.",
		),
	summary: z.string().optional(),
	tags: z.union([z.array(z.string()), z.string()]).optional(),
	audience: z.array(z.string()).optional(),
	preconditions: SkillPreconditionsSchema.optional(),
	lifecycleState: SkillLifecycleStateSchema.optional().describe(
		"Target lifecycle state. Turning a draft back on requires a signed-in active organization owner or admin and restores its manifest schedule. Archiving is refused while the skill has users that would stop working (see usedBy on the skill read); an unchanged archived skill returns to its earlier state without a new certification.",
	),
	acknowledgeUsedBy: z
		.array(z.string().min(1).max(300))
		.max(50)
		.optional()
		.describe(
			"Only when archiving a skill that is in use: the key of every user that will stop working, exactly as the refusal lists them.",
		),
	paceLayer: SkillPaceLayerSchema.optional().describe(
		"Manual pace-layer override. Auto-derived from lifecycle otherwise; requires force: true and human/operator authority, and is re-derived on the next lifecycle transition.",
	),
	force: z
		.boolean()
		.optional()
		.describe(
			"Human/operator override for execute-to-promote lifecycle gating. Requires user or API-key auth; rejected for agent-authenticated callers.",
		),
	validate: z
		.enum(["error", "warn", "skip"])
		.optional()
		.default("error")
		.describe(
			"Validation gate: error throws on issues, warn logs and proceeds, skip bypasses validation",
		),
	...SkillPremortemGateShape,
});

export const SkillWorkflowLifecycleOutputSchema = z.object({
	runId: z.string(),
	status: SkillRunStatusSchema,
	engine: z.record(z.string(), JsonValueSchema).nullable().optional(),
	executionEpoch: z.number().int().min(0).optional(),
	restartId: z.string().optional(),
	restartAborted: z.boolean().optional(),
	restartRetired: z.boolean().optional(),
	deduplicated: z.boolean().optional(),
});

export const SkillScheduleControlInputSchema = z
	.object({
		organizationId: z.uuid().optional(),
		id: z
			.string()
			.min(1)
			.describe("The skill whose manifest-owned schedule to pause or resume"),
	})
	.strict();

export const SkillScheduleControlResultSchema = z.object({
	skillId: z.string(),
	slug: z.string().nullable(),
	action: z.enum(["paused", "resumed"]),
	/** False when the schedule already was in the requested state. */
	changed: z.boolean(),
	scheduleEnabled: z.boolean(),
	nextFireAt: z.string().nullable(),
});

export const SkillScheduleUpdateInputSchema = z
	.object({
		organizationId: z.uuid().optional(),
		id: z
			.string()
			.min(1)
			.describe("The skill whose manifest-owned schedule to update"),
		cron: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"New five-field UTC cron for capabilities.schedule.cron; omit to keep the current cadence",
			),
		runsAt: WorkspaceSkillRunsAtSchema.optional(),
		tediId: z
			.string()
			.min(1)
			.optional()
			.describe(
				"Active tedi to assign when adding the first schedule to a skill that has no owning tedi",
			),
		reportDelivery: SkillReportDeliverySchema.nullable().optional(),
		createOnly: z.boolean().optional(),
		activateDraft: z.boolean().optional(),
		enabled: z
			.boolean()
			.optional()
			.describe(
				"New capabilities.schedule.enabled state; omit to keep the current state",
			),
	})
	.strict()
	.refine(
		(value) =>
			value.cron !== undefined ||
			value.enabled !== undefined ||
			value.runsAt !== undefined ||
			value.reportDelivery !== undefined,
		{
			message: "Provide a cadence, enabled state or report delivery",
		},
	);

export const SkillScheduleUpdateResultSchema = z.object({
	skillId: z.string(),
	slug: z.string().nullable(),
	action: z.literal("updated"),
	/** False when the schedule already held the requested cron and state. */
	changed: z.boolean(),
	cron: z.string(),
	runsAt: WorkspaceSkillRunsAtSchema.optional(),
	scheduleEnabled: z.boolean(),
	nextFireAt: z.string().nullable(),
});

export const SkillWorkflowRestartFromSchema = z.object({
	name: z.string().min(1),
	count: z.number().int().min(1).optional(),
	type: z.enum(["do", "sleep", "waitForEvent"]).optional(),
});

export const SkillWorkshopProposalRefSchema = z.object({
	id: z.string().optional(),
	slug: z.string().optional(),
});

const SkillWorkshopRecordInputSchema = SkillRecordInputSchema.extend({
	revisionReasoning: z
		.string()
		.optional()
		.describe("Why this proposal should exist"),
});

/**
 * Exact `propose_skill` (skills.proposeWorkshop) input shape. Exported so the
 * trajectory-mining composer tests can assert their payloads parse against
 * the real Workshop contract.
 */
export const SkillWorkshopProposeInputSchema =
	SkillWorkshopRecordInputSchema.omit({ lifecycleState: true });

/**
 * Trajectory mining (WS2): deterministic Agent Workflow Memory-style miner
 * over WS1 evidence-linked rationale episodes. Exported so the miner tests
 * and the aggregate MCP surface can validate/derive the exact tool schema.
 */
export const SkillsMineCandidatesInputSchema = z.object({
	tediId: z
		.string()
		.optional()
		.describe(
			"Scope mining to one tedi's runs and own the created proposals. Required unless dryRun.",
		),
	windowDays: z
		.number()
		.int()
		.min(1)
		.max(90)
		.optional()
		.describe("Episode lookback window in days (default 14)"),
	minSupport: z
		.number()
		.int()
		.min(3)
		.max(50)
		.optional()
		.describe(
			"Minimum DISTINCT successful runs a routine must recur in (floor 3)",
		),
	maxProposals: z
		.number()
		.int()
		.min(1)
		.max(10)
		.optional()
		.describe("Cap on Skill Workshop proposals created per run (default 3)"),
	dryRun: z
		.boolean()
		.optional()
		.describe("Mine and report patterns without creating proposals"),
});

const MinedPatternSchema = z.object({
	key: z.string(),
	tools: z.array(z.string()),
	support: z.number(),
	supportRunIds: z.array(z.string()),
});

export const SkillsMineCandidatesOutputSchema = z.object({
	episodesExamined: z.number(),
	runsExamined: z.number(),
	patterns: z.array(MinedPatternSchema),
	proposed: z.array(SkillEntrySchema),
	skipped: z.array(
		z.object({
			key: z.string(),
			reason: z.string(),
			skillId: z.string().optional(),
			toolNames: z.array(z.string()).optional(),
		}),
	),
});

export const SkillWorkshopReviseInputSchema = SkillImproveInputSchema.omit({
	expectedRevision: true,
}).extend({
	revisionReasoning: z.string().optional().describe("Revision reason"),
});

const SkillWorkshopChangeSchema = z.object({
	code: z.string(),
	field: z.string(),
	before: skillWorkshopChangeValue,
	after: skillWorkshopChangeValue,
	note: z.string().optional(),
});

export const SkillWorkshopReviewSchema = z.object({
	id: z.string(),
	applied: z.boolean(),
	changes: z.array(SkillWorkshopChangeSchema),
	entry: SkillEntrySchema.nullable(),
});

export const SkillWorkflowImprovementGovernanceSchema = z.object({
	state: z.enum(["pending_activation", "activated"]),
	baselineRunId: z.string(),
	baselineSkillId: z.string(),
	baselineRevision: z.number().int().min(0),
	baselineWorkflowSha256: z.string(),
	candidateWorkflowSha256: z.string(),
	certificationRunId: z.string().nullable().optional(),
	certificationPassed: z.boolean(),
});

export const ProposeWorkflowImprovementInputSchema = z.object({
	baselineRunId: z.string().min(1),
	tediId: z.string().optional(),
	reason: z.string().min(1).max(4000),
	content: z
		.string()
		.min(1)
		.max(200_000)
		.describe("Candidate SKILL.md content"),
	files: withoutSkillDoc(
		z.record(z.string().min(1).max(300), z.string().max(500_000)),
	)
		.refine((files) => Object.keys(files).length <= 50, {
			message: "At most 50 files",
		})
		.refine((files) => "scripts/workflow.ts" in files, {
			message: "files['scripts/workflow.ts'] is required",
		}),
	description: z.string().max(2000).optional(),
	summary: z.string().max(2000).optional(),
	tags: z.array(z.string().min(1).max(64)).max(20).optional(),
});

export const SkillWorkflowImprovementValidationSchema = z.object({
	valid: z.boolean(),
	errors: z.array(SkillValidationIssueSchema),
	warnings: z.array(SkillValidationIssueSchema),
});
