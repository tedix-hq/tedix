import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { SkillEntrySchema } from "@tedix/api-contract/schemas/cognitive";
import { SkillPremortemGateShape } from "@tedix/api-contract/schemas/cognitive-skills";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import {
	RequestSkillDraftPromotionInputSchema,
	SkillDraftPromotionRequestSchema,
	SkillLifecycleStateSchema,
	SkillPromotionCandidateSchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";

export function createSkillPromotionProcedures() {
	return {
		requestDraftPromotion: oc
			.route({
				method: "POST",
				path: "/skills/request-draft-promotion",
				tags: ["cognitive"],
				summary: "Ask organization owners to keep a flow draft as a skill",
				description:
					"Opens one approval request for a flow-ephemeral draft after it has completed enough runs, with those completed runs as evidence. A repeat call returns the same request. Approving it makes the draft active so it no longer auto-archives.",
			})
			.input(RequestSkillDraftPromotionInputSchema)
			.output(SkillDraftPromotionRequestSchema),

		listPromotionCandidates: oc
			.route({
				method: "GET",
				path: "/skills/list-promotion-candidates",
				tags: ["cognitive"],
				summary:
					"List tedi-scoped skills that are eligible for org-library promotion review.",
			})
			.input(
				z.strictObject({
					tediId: z
						.string()
						.optional()
						.describe(
							"Optional tedi ID. Omit to list candidates across the org.",
						),
					appId: z.string().optional(),
					appSlug: z.string().optional().describe("Human-friendly app slug"),
					lifecycleStates: z
						.array(SkillLifecycleStateSchema)
						.optional()
						.default(["active", "proven"])
						.describe("Candidate lifecycle states to include."),
					minSuccessCount: z
						.number()
						.min(0)
						.optional()
						.default(1)
						.describe("Minimum successful uses required for candidacy."),
					limit: z.number().min(1).max(200).optional().default(50),
					offset: z.number().min(0).optional().default(0),
				}),
			)
			.output(
				z.object({
					entries: z.array(SkillPromotionCandidateSchema),
					total: z.number(),
					limit: z.number(),
					offset: z.number(),
					minSuccessCount: z.number(),
					lifecycleStates: z.array(SkillLifecycleStateSchema),
				}),
			),

		promote: oc
			.route({
				method: "POST",
				path: "/skills/promote",
				tags: ["cognitive"],
				summary:
					"Promote a tedi-scoped candidate skill into a baseline org-library skill.",
			})
			.input(
				z.object({
					id: z.string().optional(),
					slug: z.string().optional(),
					dryRun: z.boolean().optional().default(true),
					visibility: CognitiveVisibilitySchema.optional().default("org"),
					lifecycleState: SkillLifecycleStateSchema.optional().describe(
						"Target lifecycle state. Defaults to active, while preserving proven/crystallized candidates.",
					),
					supersedesId: z
						.string()
						.nullable()
						.optional()
						.describe(
							"Optional baseline skill id that this promotion supersedes",
						),
					revisionReasoning: z
						.string()
						.optional()
						.describe("Reason this candidate is accepted into the org library"),
					force: z
						.boolean()
						.optional()
						.describe(
							"Human/operator override for execute-to-promote lifecycle gating. Requires user or API-key auth; rejected for agent-authenticated callers.",
						),
					...SkillPremortemGateShape,
				}),
			)
			.output(
				z.object({
					id: z.string(),
					applied: z.boolean(),
					changes: z.array(
						z.object({
							code: z.string(),
							field: z.string(),
							before: z.unknown().optional(),
							after: z.unknown().optional(),
							note: z.string().optional(),
						}),
					),
					entry: SkillEntrySchema.nullable(),
				}),
			),
	};
}
