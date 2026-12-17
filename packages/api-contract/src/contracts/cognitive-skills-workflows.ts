import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { SkillLifecycleStateSchema } from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import {
	SkillRunSchema,
	SkillRunPastEpochSchema,
	SkillRunStatusSchema,
	SkillRunSummarySchema,
	SkillRunTriggerSchema,
	SkillWorkflowRetryCandidateSchema,
	SkillWorkflowRunTimelineSchema,
	SkillScheduleSchema,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import {
	SkillRetrievalOutcomesSchema,
	SkillWorkflowArtifactSummarySchema,
	SkillWorkflowReliabilitySchema,
	SkillWorkflowRevisionSchema,
	SkillWorkflowStepSchema,
	SkillWorkflowStepTediActivitySchema,
	SkillWorkflowToolCallSchema,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import {
	CheckWorkItemWatchInputSchema,
	StartWorkItemWatchInputSchema,
	StartWorkItemWatchOutputSchema,
	WorkItemWatchStatusSchema,
} from "@tedix/api-contract/schemas/flow-watch";
import {
	ClearRunSensitiveDataLatchResultSchema,
	RunSensitiveDataLatchQuerySchema,
	RunSensitiveDataLatchStateSchema,
} from "@tedix/api-contract/schemas/sensitive-data-latch";
import {
	SkillWorkflowInputDataSchema,
	SkillWorkflowLifecycleOutputSchema,
	SkillScheduleControlInputSchema,
	SkillScheduleControlResultSchema,
	SkillScheduleUpdateInputSchema,
	SkillScheduleUpdateResultSchema,
	SkillWorkflowRestartFromSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";
import {
	StatelessDestructiveConfirmationShape,
	destructiveAuditReason,
} from "@tedix/api-contract/schemas/destructive-confirmation";

export function createSkillWorkflowProcedures() {
	return {
		runWorkflow: oc
			.route({
				method: "POST",
				path: "/skills/run-workflow",
				tags: ["cognitive"],
				mcp: {
					tool: "run_skill_workflow",
					kind: "destructive",
					nameScopes: { run_skill_workflow: "mcp:skills" },
					scope: "mcp:skills.write",
				},
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed workflow dispatch",
					),
					certification: z
						.boolean()
						.optional()
						.describe(
							"Owner/admin-only certification run; allows the pinned draft revision's declared manifest calls",
						),
					runId: z
						.string()
						.uuid()
						.optional()
						.describe(
							"Caller-supplied stable run id for safely retrying a dispatch. When both fields are supplied, runId is the explicit workflow identity and idempotencyKey is retained as audit context.",
						),
					idempotencyKey: z
						.string()
						.min(1)
						.max(128)
						.optional()
						.describe(
							"Stable caller key forwarded to the runtime for idempotent admission. When runId is absent, the runtime derives an opaque identity from organization, skill, tedi, and this key.",
						),
					workItemId: z
						.string()
						.uuid()
						.optional()
						.describe(
							"Canonical Work Item admitted with the flow and propagated automatically to every workflow MCP call and artifact receipt.",
						),
					expectedSkillRevision: z
						.number()
						.int()
						.positive()
						.optional()
						.describe(
							"Reject dispatch when the selected skill revision differs from the reviewed revision",
						),
					skillId: z
						.string()
						.max(128)
						.optional()
						.describe("Skill UUID — provide either skillId or slug"),
					slug: z
						.string()
						.max(160)
						.optional()
						.describe("Skill slug — alternative to skillId"),
					tediId: z.string().max(128).describe("Tedi that owns this run"),
					resourceAccessEnvelope: OsDerivedAccessEnvelopeSchema.optional(),
					params: SkillWorkflowInputDataSchema.optional().describe(
						"Workflow input params, up to 64 KiB of serialized UTF-8 JSON",
					),
				}),
			)
			.output(
				z.object({
					runId: z.string(),
					workflowInstanceId: z.string(),
					status: SkillRunStatusSchema,
					idempotencyKey: z.string().nullable().optional(),
					workItemId: z.string().nullable(),
					deduplicated: z.boolean(),
				}),
			),

		runWorkflowStatus: oc
			.route({
				method: "GET",
				path: "/skills/run-workflow-status",
				tags: ["cognitive"],
				mcp: {
					tool: "get_skill_workflow_status",
					kind: "read",
					scope: "mcp:skills.read",
				},
			})
			.input(z.object({ runId: z.string(), tediId: z.string().optional() }))
			.output(SkillRunSchema),

		/** Human observation of an effect after a canonical terminal workflow run. */
		recordRunEffectObservation: oc
			.route({
				method: "POST",
				path: "/skills/run-effect-observation",
				tags: ["cognitive"],
				mcp: { scope: "mcp:skills.write" },
			})
			.input(
				z.strictObject({
					runId: z.uuid(),
					observedState: z.enum(["confirmed", "contradicted", "uncertain"]),
					evidenceRef: z.string().trim().min(1).max(300),
					effectNote: z.string().trim().min(1).max(1500),
				}),
			)
			.output(
				z.strictObject({
					id: z.uuid(),
					runId: z.uuid(),
					workItemId: z.uuid(),
					observedState: z.enum(["confirmed", "contradicted", "uncertain"]),
					source: z.literal("human_attestation"),
					observedAt: z.iso.datetime(),
				}),
			),

		/** Advisory semantic alignment, never proof of task success or promotion. */
		getRunUsefulness: oc
			.route({
				method: "GET",
				path: "/skills/run-usefulness",
				tags: ["cognitive"],
				mcp: { scope: "mcp:skills.read" },
			})
			.input(z.strictObject({ runId: z.uuid() }))
			.output(
				z.strictObject({
					runId: z.uuid(),
					workItemId: z
						.uuid()
						.nullable()
						.describe(
							"Null when the canonical run has no linked Work Item; assessment abstains before inference.",
						),
					alignment: z.enum(["supports", "contradicts", "unknown"]),
					reason: z.enum([
						"unlinked",
						"not_terminal",
						"no_accepted_outcome",
						"no_observation",
						"evidence_overflow",
						"model_unavailable",
						"assessment",
					]),
					evidenceSource: z.enum(["human_attestation", "none"]),
					observationIds: z.array(z.uuid()).max(5),
				}),
			),

		runWorkflowCancel: oc
			.route({
				method: "POST",
				path: "/skills/run-workflow-cancel",
				tags: ["cognitive"],
				mcp: {
					tool: "cancel_skill_workflow",
					kind: "destructive",
					nameScopes: { cancel_skill_workflow: "mcp:skills" },
					scope: "mcp:skills.admin",
				},
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed workflow cancellation",
					),
					runId: z.string(),
					tediId: z.string().optional(),
					rollback: z
						.boolean()
						.optional()
						.default(false)
						.describe(
							"Run registered Cloudflare Workflow rollback handlers before termination",
						),
				}),
			)
			.output(
				z.object({
					runId: z.string(),
					status: SkillRunStatusSchema,
					engine: z.record(z.string(), JsonValueSchema).nullable().optional(),
					cancellation: z
						.object({
							state: z.literal("stopping"),
							durable: z.literal(true),
						})
						.optional()
						.describe(
							"The cancellation intent is durable, but the runtime has not yet confirmed termination. Poll runWorkflowStatus for the terminal outcome.",
						),
				}),
			),

		startWorkItemWatch: oc
			.route({
				method: "POST",
				path: "/skills/start-work-item-watch",
				tags: ["cognitive"],
				mcp: {
					tool: "start_work_item_watch",
					kind: "write",
					scope: "mcp:skills.write",
				},
			})
			.input(StartWorkItemWatchInputSchema)
			.output(StartWorkItemWatchOutputSchema),

		checkWorkItemWatch: oc
			.route({
				method: "POST",
				path: "/skills/check-work-item-watch",
				tags: ["cognitive"],
				// Only a running flow.watch may call it (trusted run header); tedis reach it through their own tool surface.
				mcp: {
					tool: "check_work_item_watch",
					kind: "read",
					scope: "mcp:skills.read",
					hidden: true,
				},
			})
			.input(CheckWorkItemWatchInputSchema)
			.output(WorkItemWatchStatusSchema),

		runWorkflowSendEvent: oc
			.route({
				method: "POST",
				path: "/skills/run-workflow-send-event",
				tags: ["cognitive"],
				mcp: {
					tool: "send_skill_workflow_event",
					kind: "destructive",
					nameScopes: { send_skill_workflow_event: "mcp:skills" },
					scope: "mcp:skills.admin",
				},
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed workflow event",
					),
					runId: z.string().max(128),
					tediId: z.string().max(128).optional(),
					type: z
						.string()
						.min(1)
						.max(128)
						.describe(
							"Event type matched by step.waitForEvent (e.g. 'content-approved')",
						),
					payload: SkillWorkflowInputDataSchema.optional().describe(
						"Event payload, up to 64 KiB of serialized UTF-8 JSON",
					),
				}),
			)
			.output(z.object({ ok: z.boolean() })),

		runWorkflowHistory: oc
			.route({
				method: "GET",
				path: "/skills/run-workflow-history",
				tags: ["cognitive"],
				summary:
					"List recent workflow runs — org-wide fleet view when no tedi/skill filter is given",
				mcp: {
					tool: "list_skill_workflow_history",
					kind: "read",
					scope: "mcp:skills.read",
				},
			})
			.input(
				z.object({
					tediId: z
						.string()
						.optional()
						.describe("Filter to one tedi's runs (optionally with skillId)"),
					skillId: z.string().optional().describe("Filter to one skill's runs"),
					skillTag: z
						.string()
						.min(1)
						.max(100)
						.optional()
						.describe("Filter to runs whose skill carries this exact tag"),
					status: SkillRunStatusSchema.optional().describe(
						"Match the current status or a terminal status in an earlier execution epoch",
					),
					trigger: SkillRunTriggerSchema.optional().describe(
						"Filter by what started the run",
					),
					skillRevision: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("Filter to runs of one skill revision"),
					startedAfter: z.iso
						.datetime()
						.optional()
						.describe("Only runs started at or after this ISO time"),
					limit: z.number().int().min(1).max(200).optional().default(50),
					offset: z
						.number()
						.int()
						.min(0)
						.optional()
						.default(0)
						.describe("Number of persisted history rows to skip"),
					reconcile: z
						.boolean()
						.optional()
						.default(true)
						.describe(
							"Set false for a strictly read-only snapshot of persisted run history; no workflow engine reconciliation or repair is attempted.",
						),
				}),
			)
			.output(z.object({ runs: z.array(SkillRunSummarySchema) })),

		listWorkflowRetryCandidates: oc
			.route({
				mcp: {
					tool: "list_skill_workflow_retry_candidates",
					kind: "read",
					nameScopes: { list_skill_workflow_retry_candidates: "mcp:skills" },
				},
				method: "GET",
				path: "/skills/list-workflow-retry-candidates",
				tags: ["cognitive"],
				summary:
					"List failed skill workflow runs whose canonical engine state is restartable",
				description:
					"Returns exact run/tedi/epoch identity and an epoch-bound restartId after reconciling each bounded candidate with the workflow engine. This is the safe retry inbox; clients must not infer retry eligibility from generic history.",
			})
			.input(
				z.object({
					limit: z.number().int().min(1).max(50).optional().default(20),
				}),
			)
			.output(
				z.object({ candidates: z.array(SkillWorkflowRetryCandidateSchema) }),
			),

		getWorkflowRunTimeline: oc
			.route({
				method: "GET",
				path: "/skills/get-workflow-run-timeline",
				tags: ["cognitive"],
				summary: "Read the full current execution epoch timeline",
				mcp: { scope: "mcp:skills.read" },
			})
			.input(z.object({ runId: z.string(), tediId: z.string().optional() }))
			.output(SkillWorkflowRunTimelineSchema),

		getWorkflowStepTediActivity: oc
			.route({
				method: "GET",
				path: "/skills/get-workflow-step-tedi-activity",
				tags: ["cognitive"],
				summary:
					"Read canonical tedi activity linked to one workflow call receipt",
				mcp: { scope: "mcp:skills.read" },
			})
			.input(
				z.object({
					runId: z.string().min(1),
					tediId: z.string().optional(),
					executionEpoch: z.number().int().nonnegative(),
					path: z.string().min(1).max(2048),
					attempt: z.number().int().positive(),
				}),
			)
			.output(SkillWorkflowStepTediActivitySchema),

		inspectWorkflowRun: oc
			.route({
				mcp: { tool: "inspect_skill_workflow_run", kind: "read" },
				method: "GET",
				path: "/skills/inspect-workflow-run",
				tags: ["cognitive"],
				summary: "Inspect one workflow run and its agent-readable evidence",
			})
			.input(
				z.object({
					runId: z.string(),
					tediId: z.string().optional(),
					includeSource: z.boolean().optional().default(false),
					includeArtifactContent: z.boolean().optional().default(false),
				}),
			)
			.output(
				z.object({
					run: SkillRunSchema,
					revision: SkillWorkflowRevisionSchema,
					previousEpochs: z.array(SkillRunPastEpochSchema).optional(),
					failedStep: z.string().optional(),
					workflowSource: z.string().nullable().optional(),
					skillDoc: z.string().nullable().optional(),
					artifacts: z.array(SkillWorkflowArtifactSummarySchema),
					steps: z.array(SkillWorkflowStepSchema),
					toolCalls: z.array(SkillWorkflowToolCallSchema),
					warnings: z.array(z.string()),
				}),
			),

		listWorkflowSteps: oc
			.route({
				mcp: { tool: "list_skill_workflow_steps", kind: "read" },
				method: "GET",
				path: "/skills/list-workflow-steps",
				tags: ["cognitive"],
				summary: "List durable step, retry, rollback, sleep, and wait records",
			})
			.input(
				z.object({
					runId: z.string(),
					tediId: z.string().optional(),
					name: z.string().optional(),
					kind: SkillWorkflowStepSchema.shape.kind.optional(),
					limit: z.number().int().min(1).max(500).optional().default(200),
					offset: z.number().int().min(0).optional().default(0),
					includeContent: z.boolean().optional().default(true),
				}),
			)
			.output(
				z.object({
					steps: z.array(SkillWorkflowStepSchema),
					truncated: z.boolean(),
					nextOffset: z.number().int().min(0).nullable(),
				}),
			),

		listWorkflowToolCalls: oc
			.route({
				mcp: { tool: "list_skill_workflow_tool_calls", kind: "read" },
				method: "GET",
				path: "/skills/list-workflow-tool-calls",
				tags: ["cognitive"],
				summary: "List MCP tool-call receipts recorded by workflow steps",
			})
			.input(
				z.object({
					runId: z.string(),
					tediId: z.string().optional(),
					stepName: z.string().optional(),
					attempt: z.number().int().min(1).optional(),
					limit: z.number().int().min(1).max(500).optional().default(200),
					offset: z.number().int().min(0).optional().default(0),
					includeContent: z.boolean().optional().default(true),
				}),
			)
			.output(
				z.object({
					toolCalls: z.array(SkillWorkflowToolCallSchema),
					truncated: z.boolean(),
					nextOffset: z.number().int().min(0).nullable(),
				}),
			),

		listWorkflowRevisions: oc
			.route({
				mcp: { tool: "list_skill_workflow_revisions", kind: "read" },
				method: "GET",
				path: "/skills/list-workflow-revisions",
				tags: ["cognitive"],
				summary: "List workflow revisions observed on executed runs",
				description:
					"Requires skillId or slug. tediId optionally narrows the executed-run sample and is injected by a tedi-prefixed MCP namespace.",
			})
			.input(
				z.object({
					skillId: z
						.string()
						.optional()
						.describe("Required unless slug is provided"),
					slug: z
						.string()
						.optional()
						.describe("Required unless skillId is provided"),
					tediId: z.string().optional(),
					limit: z.number().int().min(1).max(200).optional().default(100),
				}),
			)
			.output(
				z.object({
					provenance: z.literal("observed_executed_runs"),
					sampledRunCount: z.number().int().min(0),
					mayBeTruncated: z.boolean(),
					revisions: z.array(SkillWorkflowRevisionSchema),
				}),
			),

		getWorkflowRevision: oc
			.route({
				mcp: { tool: "get_skill_workflow_revision", kind: "read" },
				method: "GET",
				path: "/skills/get-workflow-revision",
				tags: ["cognitive"],
				summary: "Read the pinned workflow revision from one executed run",
			})
			.input(
				z.object({
					runId: z.string(),
					tediId: z.string().optional(),
					includeSource: z.boolean().optional().default(true),
				}),
			)
			.output(
				z.object({
					provenance: z.literal("observed_executed_run"),
					revision: SkillWorkflowRevisionSchema,
					workflowSource: z.string().nullable().optional(),
					skillDoc: z.string().nullable().optional(),
				}),
			),

		compareWorkflowRevisions: oc
			.route({
				mcp: { tool: "compare_skill_workflow_revisions", kind: "read" },
				method: "GET",
				path: "/skills/compare-workflow-revisions",
				tags: ["cognitive"],
				summary: "Compare pinned revisions from two executed workflow runs",
			})
			.input(
				z.object({
					baselineRunId: z.string(),
					candidateRunId: z.string(),
					tediId: z.string().optional(),
					includeSource: z.boolean().optional().default(false),
				}),
			)
			.output(
				z.object({
					provenance: z.literal("observed_executed_runs"),
					baseline: SkillWorkflowRevisionSchema,
					candidate: SkillWorkflowRevisionSchema,
					changes: z.object({
						revisionDelta: z.number().int().nullable(),
						workflowSourceChanged: z.boolean(),
						skillDocChanged: z.boolean(),
						workerVersionChanged: z.boolean(),
						executionCompatibilityChanged: z.boolean(),
						compatibilityDateChanged: z.boolean(),
						dispatchShimVersionChanged: z.boolean(),
						dynamicWorkflowsVersionChanged: z.boolean(),
						loaderConfigChanged: z.boolean(),
						tenantLimitsChanged: z.boolean(),
						workflowSourceLineDelta: z.number().int().nullable(),
						skillDocLineDelta: z.number().int().nullable(),
					}),
					baselineSource: z.string().nullable().optional(),
					candidateSource: z.string().nullable().optional(),
					baselineSkillDoc: z.string().nullable().optional(),
					candidateSkillDoc: z.string().nullable().optional(),
				}),
			),

		getRetrievalOutcomes: oc
			.route({
				method: "GET",
				path: "/skills/get-retrieval-outcomes",
				tags: ["cognitive"],
				summary:
					"Count verified and unknown outcomes for one retrieved skill over the past 24 hours",
				mcp: { scope: "mcp:skills.read" },
			})
			.input(z.object({ skillId: z.string().uuid() }))
			.output(SkillRetrievalOutcomesSchema),

		getWorkflowReliability: oc
			.route({
				mcp: { tool: "get_skill_workflow_reliability", kind: "read" },
				method: "GET",
				path: "/skills/get-workflow-reliability",
				tags: ["cognitive"],
				summary: "Aggregate bounded workflow-run and step reliability evidence",
				description:
					"Requires at least one of skillId, slug, or tediId. A tediId alone aggregates that tedi's bounded run sample; with a skill selector it narrows the sample to that workflow.",
			})
			.input(
				z.object({
					skillId: z
						.string()
						.optional()
						.describe("Optional when slug or tediId is provided"),
					slug: z
						.string()
						.optional()
						.describe("Optional when skillId or tediId is provided"),
					tediId: z.string().optional(),
					limit: z.number().int().min(1).max(200).optional().default(100),
				}),
			)
			.output(SkillWorkflowReliabilitySchema),

		listWorkflowSchedules: oc
			.route({
				mcp: { tool: "list_skill_workflow_schedules", kind: "read" },
				method: "GET",
				path: "/skills/list-workflow-schedules",
				tags: ["cognitive"],
				summary: "List manifest-owned skill workflow schedules",
			})
			.input(
				z.object({
					skillId: z.string().optional(),
					slug: z.string().optional(),
					tediId: z.string().optional(),
					enabled: z.boolean().optional(),
					limit: z.number().int().min(1).max(200).optional().default(100),
					offset: z
						.number()
						.int()
						.min(0)
						.optional()
						.default(0)
						.describe("Zero-based page offset; omitted by legacy callers"),
					query: z
						.string()
						.trim()
						.max(120)
						.optional()
						.describe("Optional cron or linked-skill metadata search"),
				}),
			)
			.output(
				z.object({
					schedules: z.array(
						SkillScheduleSchema.extend({
							skillTitle: z.string().nullable(),
							lifecycleState: SkillLifecycleStateSchema.nullable(),
						}),
					),
					total: z.number().int().nonnegative(),
					offset: z.number().int().nonnegative(),
					limit: z.number().int().positive(),
					nextOffset: z
						.number()
						.int()
						.nonnegative()
						.nullable()
						.describe("Next page offset, or null when this is the last page"),
				}),
			),

		pauseWorkflow: oc
			.route({
				mcp: {
					tool: "pause_skill_workflow",
					kind: "write",
					nameScopes: { pause_skill_workflow: "mcp:skills" },
				},
				method: "POST",
				path: "/skills/pause-workflow",
				tags: ["cognitive"],
			})
			.input(z.object({ runId: z.string(), tediId: z.string().optional() }))
			.output(SkillWorkflowLifecycleOutputSchema),

		resumeWorkflow: oc
			.route({
				mcp: {
					tool: "resume_skill_workflow",
					kind: "write",
					nameScopes: { resume_skill_workflow: "mcp:skills" },
				},
				method: "POST",
				path: "/skills/resume-workflow",
				tags: ["cognitive"],
			})
			.input(z.object({ runId: z.string(), tediId: z.string().optional() }))
			.output(SkillWorkflowLifecycleOutputSchema),

		removeSchedule: oc
			.route({
				mcp: { tool: "remove_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/remove-schedule",
				tags: ["cognitive"],
				summary: "Remove a skill schedule",
				description:
					"Owner/admin only. Removes capabilities.schedule from the skill revision and deletes its timer. Does not cancel runs already dispatched. Repeating the call is safe.",
			})
			.input(SkillScheduleControlInputSchema)
			.output(z.object({ skillId: z.string(), removed: z.boolean() })),

		pauseSchedule: oc
			.route({
				mcp: { tool: "pause_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/pause-schedule",
				tags: ["cognitive"],
				summary: "Pause a skill's schedule",
				description:
					"Turn off future scheduled runs of one skill (capabilities.schedule.enabled: false) and nothing else: cron, params, workflow and body stay as they are, so resume_skill_schedule restores the same cadence. Use for 'pause the schedule of skill <id>'. Idempotent: an already paused schedule records no revision. Does not cancel an in-flight run; a factory lane is paused with pause_factory.",
			})
			.input(SkillScheduleControlInputSchema)
			.output(SkillScheduleControlResultSchema),

		resumeSchedule: oc
			.route({
				mcp: { tool: "resume_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/resume-schedule",
				tags: ["cognitive"],
				summary: "Resume a skill's schedule",
				description:
					"Turn a paused skill schedule back on (capabilities.schedule.enabled: true) with its existing cron and params; does not run it immediately. Idempotent. The skill must be active to fire.",
			})
			.input(SkillScheduleControlInputSchema)
			.output(SkillScheduleControlResultSchema),

		updateSchedule: oc
			.route({
				mcp: { tool: "update_skill_schedule", kind: "write" },
				method: "POST",
				path: "/skills/update-schedule",
				tags: ["cognitive"],
				summary: "Update a skill's schedule",
				description:
					"Change one skill's schedule policy (capabilities.schedule.cron and/or enabled) in a single skill revision; params, workflow and body stay as they are. Use for 'run skill <id> at a different time' or a combined retime-and-toggle. Idempotent: an unchanged policy records no revision. A plain on/off flip can also use pause_skill_schedule/resume_skill_schedule.",
			})
			.input(SkillScheduleUpdateInputSchema)
			.output(SkillScheduleUpdateResultSchema),

		restartWorkflow: oc
			.route({
				mcp: {
					tool: "restart_skill_workflow",
					kind: "destructive",
					nameScopes: { restart_skill_workflow: "mcp:skills" },
				},
				method: "POST",
				path: "/skills/restart-workflow",
				tags: ["cognitive"],
				description:
					"Restarts an engine instance from the beginning or a named step. Restarting a terminal run opens a new CAS-guarded durable submission attempt while preserving the prior terminal attempt. Operator recovery can instead burn a verified no-start ambiguous epoch as a canceled submission/run with abortUnknown, without invoking the engine; that permanently retires the ambiguous Workflow instance, so subsequent work needs a new runId.",
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason for the confirmed workflow restart; required when abortUnknown closes an ambiguous restart intent",
					),
					runId: z.string(),
					tediId: z.string().optional(),
					restartId: z
						.string()
						.min(1)
						.max(128)
						.describe(
							"Caller-stable idempotency key for this restart command; retry with the same value to repair partial API/ledger failures without invoking the engine again",
						),
					abortUnknown: z
						.boolean()
						.optional()
						.default(false)
						.describe(
							"Operator recovery only: after verifying this pending/unknown reserved epoch never started, burn its exact submission/run projection as canceled and permanently retire that Workflow instance. Requires reason, never invokes the engine, exact retries must reuse restartId/from/reason, and subsequent work needs a new runId.",
						),
					from: SkillWorkflowRestartFromSchema.optional(),
				}),
			)
			.output(SkillWorkflowLifecycleOutputSchema),

		retireUnstartedWorkflow: oc
			.route({
				mcp: { tool: "retire_unstarted_skill_workflow", kind: "destructive" },
				method: "POST",
				path: "/skills/retire-unstarted-workflow",
				tags: ["cognitive"],
				description:
					"Stop an old run whose accepted restart never began. Never starts, restarts, or terminates the engine and never invokes a model. Requires a terminal engine read, the exact accepted restartId/from and no start/outcome evidence for its reserved epoch. Permanently fences late starts; an interrupted cancellation record is repaired only by the same exact command.",
			})
			.input(
				z.strictObject({
					...StatelessDestructiveConfirmationShape,
					runId: z.string(),
					tediId: z.string().optional(),
					restartId: z.string().min(1).max(128),
					from: SkillWorkflowRestartFromSchema.optional(),
					reason: z
						.string()
						.min(1)
						.max(4000)
						.describe(
							"Audit reason: stop this old run only, without restarting the engine or invoking a model.",
						),
				}),
			)
			.output(SkillWorkflowLifecycleOutputSchema),

		approveWorkflow: oc
			.route({
				mcp: {
					tool: "approve_skill_workflow",
					kind: "destructive",
					nameScopes: { approve_skill_workflow: "mcp:skills" },
				},
				method: "POST",
				path: "/skills/approve-workflow",
				tags: ["cognitive"],
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					reason: destructiveAuditReason(
						"Audit reason recorded with the approval decision",
					),
					runId: z.string(),
					tediId: z.string().optional(),
					approvalId: z.string().min(1).max(128),
					payload: z.record(z.string(), z.unknown()).optional(),
				}),
			)
			.output(SkillWorkflowLifecycleOutputSchema),

		rejectWorkflow: oc
			.route({
				mcp: {
					tool: "reject_skill_workflow",
					kind: "destructive",
					nameScopes: { reject_skill_workflow: "mcp:skills" },
				},
				method: "POST",
				path: "/skills/reject-workflow",
				tags: ["cognitive"],
			})
			.input(
				z.object({
					...StatelessDestructiveConfirmationShape,
					runId: z.string(),
					tediId: z.string().optional(),
					approvalId: z.string().min(1).max(128),
					reason: z.string().min(1).max(4000).optional(),
					payload: z.record(z.string(), z.unknown()).optional(),
				}),
			)
			.output(SkillWorkflowLifecycleOutputSchema),

		getRunSensitiveDataLatch: oc
			.route({
				method: "GET",
				path: "/skills/run-sensitive-data-latch",
				tags: ["cognitive"],
				summary: "Read a run's sensitive-data lock",
				description:
					"Shows whether a skill run or Home run has read data marked sensitive. While the lock is set, the run cannot send data outside the organization (publish, share link, post, outbound message) and no grant or policy approves its actions automatically. Use before planning an action for a run; `known: false` means no such run in this organization.",
				mcp: {
					tool: "get_run_sensitive_data_latch",
					kind: "read",
					scope: "mcp:skills.read",
				},
			})
			.input(RunSensitiveDataLatchQuerySchema)
			.output(RunSensitiveDataLatchStateSchema),

		clearRunSensitiveDataLatch: oc
			.route({
				method: "POST",
				path: "/skills/clear-run-sensitive-data-latch",
				tags: ["cognitive"],
				summary: "Clear a run's sensitive-data lock after review",
				description:
					"An owner or admin confirms they reviewed what the run read and clears the lock so the run may publish or share again. Recorded as an audit event (run.sensitive_data_latch_cleared). Idempotent: an unlocked run reports cleared: false.",
				mcp: {
					tool: "clear_run_sensitive_data_latch",
					kind: "destructive",
					scope: "mcp:skills.admin",
				},
			})
			.input(
				z.object({
					...RunSensitiveDataLatchQuerySchema.shape,
					reason: z.string().trim().min(1).max(2000),
				}),
			)
			.output(ClearRunSensitiveDataLatchResultSchema),

		revokeSkillRun: oc
			.route({
				mcp: { tool: "revoke_skill_run", kind: "destructive" },
				method: "POST",
				path: "/skills/revoke-run",
				tags: ["cognitive"],
				summary: "Retire and revoke a terminal skill workflow run",
				description:
					"Requires a terminal D1 run with no open admission/restart ambiguity. An unretired instance also requires a first-hand terminal Cloudflare engine snapshot; an operator-abort tombstone is already durable no-start proof, and a prior REVOKED claim resumes cleanup without re-reading the retired engine. Atomically retires the Workflow instance, clears result/cost output, and stamps the REVOKED audit marker before deleting D1/R2 artifacts plus memory facts whose source is exactly skill://runs/{runId}. Active or ambiguous runs conflict before cleanup; retired instances cannot restart. The skill_runs identity/source row remains for audit. Muscle entries have no run-source link yet and are not deleted. Idempotent retries repair partial cleanup.",
			})
			.input(
				z.object({
					runId: z.string(),
					reason: z.string().optional(),
					skillId: z
						.string()
						.optional()
						.describe(
							"Optional cross-check that the run belongs to this skill",
						),
				}),
			)
			.output(
				z.object({
					runId: z.string(),
					revoked: z.boolean(),
					artifactsDeleted: z.number(),
					r2ObjectsDeleted: z.number(),
					factsDeleted: z
						.number()
						.describe(
							"Count of memory facts removed for source skill://runs/{runId}",
						),
					musclesDeleted: z
						.number()
						.describe(
							"Count of muscle memory entries removed (0 until link exists)",
						),
					reason: z.string().optional(),
				}),
			),

		getRunArtifact: oc
			.route({
				method: "POST",
				path: "/skills/get-run-artifact",
				tags: ["cognitive"],
				summary: "Read a single artifact produced by a skill workflow run",
				description:
					"Returns one artifact at `skill://{slug}/runs/{runId}/{path}` (path is run-relative — e.g. `inputs.json`, `manifest.json`, `timeline.json`, `outputs/{step}.json`). Inline payloads return content directly; R2-spilled artifacts are fetched and streamed back. Performs ownership check: caller's org must own the run, and the run must belong to the requested skill.",
				mcp: {
					tool: "get_skill_run_artifact",
					kind: "read",
					scope: "mcp:skills.read",
				},
			})
			.input(
				z.object({
					runId: z.string(),
					tediId: z.string().optional(),
					path: z
						.string()
						.describe("Run-relative path, e.g. 'outputs/scrape-2.json'"),
					skillId: z
						.string()
						.optional()
						.describe(
							"Optional cross-check that the run belongs to this skill",
						),
					mediaUrl: z
						.boolean()
						.optional()
						.describe(
							"When true, also return a short-lived signed `url` that serves the decoded media bytes (extracted from base64-in-JSON artifacts) with the right Content-Type — directly viewable in a browser. Skips returning large `content` inline.",
						),
					mediaInline: z
						.boolean()
						.optional()
						.describe(
							"When true, return the media as `mediaBase64` + `mimeType` (extracted from base64-in-JSON artifacts) instead of raw `content`. For session-authenticated callers (e.g. Tedix OS) that render a `data:` URL — no expiring token, so the reference survives transcript scrollback. Use `mediaUrl` for shareable/external links; use `mediaInline` for an authed in-app render. Best for images; large video should still use `mediaUrl` to avoid base64-over-RPC bloat.",
						),
				}),
			)
			.output(
				z.object({
					path: z.string(),
					mimeType: z.string(),
					sizeBytes: z.number(),
					outcome: z.enum(["pending", "success", "failure"]),
					attempt: z.number(),
					createdAt: z.string().nullable().optional(),
					/** Hex SHA-256 of the stored bytes. Re-hash `content` and compare to prove the evidence was not altered. Null for artifacts written before content-addressing. */
					sha256: z.string().nullable().optional(),
					/** Inline content (string). Null if artifact was spilled to R2 — see `r2Available`. */
					content: z.string().nullable(),
					/** True when artifact lives in R2; client should not parse `content` as the value. */
					r2Available: z.boolean(),
					/** Short-lived signed URL serving decoded media (only when `mediaUrl: true`). */
					url: z.string().nullable().optional(),
					/** ISO expiry of `url`. */
					urlExpiresAt: z.string().nullable().optional(),
					/** MIME type of the decoded media bytes, distinct from the wrapper artifact's `mimeType`. */
					mediaMimeType: z.string().nullable().optional(),
					/** Stable session-authenticated Tedix OS/API media path for generated media artifacts. */
					mediaPath: z.string().nullable().optional(),
					/** Decoded media class inferred from `mediaMimeType`. */
					mediaKind: z
						.enum(["image", "video", "audio", "other"])
						.nullable()
						.optional(),
					/** Decoded media base64 (only when `mediaInline: true`); null if the artifact isn't decodable media. Pair with `mimeType` to build a `data:` URL. */
					mediaBase64: z.string().nullable().optional(),
				}),
			),

		listRunArtifacts: oc
			.route({
				method: "GET",
				path: "/skills/list-run-artifacts",
				tags: ["cognitive"],
				summary: "List all artifacts produced by a skill workflow run",
				mcp: {
					tool: "list_skill_run_artifacts",
					kind: "read",
					scope: "mcp:skills.read",
				},
			})
			.input(
				z.object({
					runId: z.string(),
					tediId: z.string().optional(),
					skillId: z
						.string()
						.optional()
						.describe(
							"Optional cross-check that the run belongs to this skill",
						),
					limit: z.number().int().min(1).max(1000).optional().default(200),
					offset: z.number().int().min(0).optional().default(0),
				}),
			)
			.output(
				z.object({
					artifacts: z.array(
						z.object({
							path: z.string(),
							mimeType: z.string(),
							sizeBytes: z.number(),
							outcome: z.enum(["pending", "success", "failure"]),
							attempt: z.number(),
							storage: z.enum(["inline", "r2"]),
							createdAt: z.string().nullable().optional(),
							/** Hex SHA-256 of the stored bytes. Null for artifacts written before content-addressing. */
							sha256: z.string().nullable().optional(),
						}),
					),
					truncated: z.boolean(),
					nextOffset: z.number().int().min(0).nullable(),
				}),
			),
	};
}
