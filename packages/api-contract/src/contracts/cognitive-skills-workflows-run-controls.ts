import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	ClearRunSensitiveDataLatchResultSchema,
	RunSensitiveDataLatchQuerySchema,
	RunSensitiveDataLatchStateSchema,
} from "@tedix/api-contract/schemas/sensitive-data-latch";
import {
	SkillWorkflowLifecycleOutputSchema,
	SkillWorkflowRestartFromSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";
import {
	StatelessDestructiveConfirmationShape,
	destructiveAuditReason,
} from "@tedix/api-contract/schemas/destructive-confirmation";

export function createSkillWorkflowRunPauseResumeProcedures() {
	return {
		pauseWorkflow: oc
			.route({
				description: "Pause a skill workflow.",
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
				description: "Resume a paused skill workflow.",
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
	};
}

export function createSkillWorkflowRunControlProcedures() {
	return {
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
				description: "Approve a proposed skill workflow for use.",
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
				description: "Reject a proposed skill workflow and record the reason.",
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
					hidden: true,
					retired: true,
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
	};
}
