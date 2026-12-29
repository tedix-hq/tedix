import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { SkillSavedVersionSchema } from "@tedix/api-contract/schemas/cognitive-skills";
import {
	SkillRunSchema,
	SkillRunPastEpochSchema,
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

export function createSkillWorkflowRunEvidenceProcedures() {
	return {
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
				z.strictObject({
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
				z.strictObject({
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
				summary:
					"List saved skill versions and workflow revisions observed on runs",
				description:
					"Requires skillId or slug. tediId optionally narrows the executed-run sample and is injected by a tedi-prefixed MCP namespace.",
			})
			.input(
				z.strictObject({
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
					savedVersions: z.array(SkillSavedVersionSchema),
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
	};
}

export function createSkillWorkflowRunArtifactProcedures() {
	return {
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
					/** Hex SHA-256 of the stored bytes. Re-hash `content` and compare to prove the evidence was not altered. Null for artifacts written before content-addressing, and when billing figures were left out of `content` for this caller. */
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
				z.strictObject({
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
