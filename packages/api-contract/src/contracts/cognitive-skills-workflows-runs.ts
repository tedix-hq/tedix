import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	SkillRunSchema,
	SkillRunStatusSchema,
	SkillRunSummarySchema,
	SkillRunTriggerSchema,
	SkillWorkflowRetryCandidateSchema,
	SkillWorkflowRunTimelineSchema,
} from "@tedix/api-contract/schemas/skill-run-schemas";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import {
	CheckWorkItemWatchInputSchema,
	StartWorkItemWatchInputSchema,
	StartWorkItemWatchOutputSchema,
	WorkItemWatchStatusSchema,
} from "@tedix/api-contract/schemas/flow-watch";
import {
	StatelessDestructiveConfirmationShape,
	destructiveAuditReason,
} from "@tedix/api-contract/schemas/destructive-confirmation";

export function createSkillWorkflowRunProcedures() {
	return {
		runWorkflowStatus: oc
			.route({
				description: "Read a skill workflow run’s current status and result.",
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
				description: "Record an observed effect of a specific skill run.",
				method: "POST",
				path: "/skills/run-effect-observation",
				tags: ["cognitive"],
				mcp: { hidden: true, retired: true, scope: "mcp:skills.write" },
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
				description: "Read the recorded usefulness assessment for a skill run.",
				method: "GET",
				path: "/skills/run-usefulness",
				tags: ["cognitive"],
				mcp: { hidden: true, retired: true, scope: "mcp:skills.read" },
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
				description: "Cancel a running skill workflow.",
				method: "POST",
				path: "/skills/run-workflow-cancel",
				tags: ["cognitive"],
				mcp: {
					tool: "cancel_skill_workflow",
					kind: "destructive",
					nameScopes: { cancel_skill_workflow: "mcp:skills" },
					scope: "mcp:skills.write",
					endpointScope: true,
					approvedMachineScopes: ["tedis:write"],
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
				description:
					"Start watching a Work Item for changes on behalf of a skill workflow.",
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
	};
}

export function createSkillWorkflowRunHistoryProcedures() {
	return {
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
				z.strictObject({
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
	};
}

export function createSkillUsageProcedures() {
	return {
		usage: oc
			.route({
				description: "Record the outcome of using a skill.",
				mcp: { tool: "track_skill_usage", renameFrom: "usage_skills" },
				method: "POST",
				path: "/skills/usage",
				tags: ["cognitive"],
			})
			.input(
				z.object({
					id: z.string(),
					success: z.boolean(),
					durationMs: z.number().optional(),
					tediId: z
						.string()
						.optional()
						.describe(
							"Tedi that executed the skill; defaults to the skill's owner tedi",
						),
					runId: z
						.string()
						.optional()
						.describe(
							"Correlation/idempotency identifier for direct telemetry; generated when omitted. It is not promotion evidence.",
						),
					error: z
						.string()
						.optional()
						.describe("Failure reason recorded on the usage event"),
				}),
			)
			.output(
				z.object({
					success: z.boolean(),
					recorded: z
						.boolean()
						.describe(
							"False when this runId was already stamped (idempotent replay)",
						),
					runId: z.string(),
					promotionEligible: z
						.boolean()
						.describe(
							"Always false for direct self-reports; lifecycle advancement requires canonical terminal workflow evidence.",
						),
				}),
			),
	};
}
