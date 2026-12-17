import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { SkillRunStatusSchema } from "@tedix/api-contract/schemas/skill-run-schemas";
import { SkillWorkflowInputDataSchema } from "@tedix/api-contract/schemas/cognitive-skills";
import {
	StatelessDestructiveConfirmationShape,
	destructiveAuditReason,
} from "@tedix/api-contract/schemas/destructive-confirmation";

export function createSkillDraftProcedures() {
	return {
		inspectDraftReadMark: oc
			.route({
				method: "GET",
				path: "/skills/draft-read-mark",
				tags: ["cognitive"],
				summary:
					"Inspect the TTL read date of one organization-shared draft without renewing it.",
				mcp: { scope: "mcp:skills.write" },
			})
			.input(z.object({ id: z.string().min(1) }))
			.output(
				z.object({
					lastReadOn: z.iso.date().nullable(),
				}),
			),

		sweepDraftTtl: oc
			.route({
				method: "POST",
				path: "/skills/sweep-draft-ttl",
				tags: ["cognitive"],
				summary:
					"Archive zero-usage draft skills past their TTL (execute-to-promote draft expiry).",
				mcp: { scope: "mcp:skills.write" },
			})
			.input(
				z.object({
					olderThanDays: z
						.number()
						.min(0)
						.max(365)
						.optional()
						.default(14)
						.describe(
							"Fallback draft inactivity TTL in days when the resolved pace layer has no draftTtlDays. Layer policy takes precedence; 0 expires all eligible drafts only in layers using this fallback.",
						),
					dryRun: z.boolean().optional().default(true),
					limit: z.number().min(1).max(1000).optional().default(500),
					review: z
						.discriminatedUnion("action", [
							z.object({ action: z.literal("preview") }),
							z.object({
								action: z.literal("archive"),
								ids: z.array(z.string().min(1)).min(1).max(50),
							}),
						])
						.optional()
						.describe(
							"Preview unused drafts or archive only reviewed IDs still eligible",
						),
				}),
			)
			.output(
				z.object({
					applied: z.boolean(),
					archived: z.number(),
					cutoff: z.string(),
					entries: z.array(
						z.object({
							id: z.string(),
							organizationId: z.string(),
							tediId: z.string().nullable().optional(),
							slug: z.string().nullable().optional(),
							title: z.string(),
							updatedAt: z.string().nullable().optional(),
						}),
					),
				}),
			),
	};
}

export function createSkillWorkflowDispatchProcedures() {
	return {
		runWorkflow: oc
			.route({
				description:
					"Start a skill workflow with the supplied inputs and return the run reference.",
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
			.errors({
				PRECONDITION_FAILED: {
					message:
						"Confirm before running a skill that can make destructive changes.",
					data: z.object({ skillRevision: z.number().int().positive() }),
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
	};
}
