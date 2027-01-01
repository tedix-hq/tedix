import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { SkillEntrySchema } from "@tedix/api-contract/schemas/cognitive";
import {
	SkillImproveInputSchema,
	SkillMutationWarningsSchema,
	SkillChatProposalInputSchema,
	SkillChatProposalSchema,
	SkillRecordInputSchema,
	SkillSavedVersionSourceSchema,
	SkillValidationIssueSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import {
	SkillLifecycleStateSchema,
	SkillPreconditionsSchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";

export const skillAuthoringProcedures = {
	getSavedVersion: oc
		.route({
			method: "GET",
			path: "/skills/get-saved-version",
			tags: ["cognitive"],
			mcp: { tool: "get_saved_skill_version", kind: "read" },
			summary:
				"Read the instructions and files saved in an earlier skill version.",
		})
		.input(
			z.strictObject({
				skillId: z.string().min(1),
				revision: z.number().int().positive(),
				tediId: z.string().min(1).optional(),
			}),
		)
		.output(SkillSavedVersionSourceSchema),

	restoreSavedVersion: oc
		.route({
			method: "POST",
			path: "/skills/restore-saved-version",
			tags: ["cognitive"],
			mcp: { tool: "restore_saved_skill_version", kind: "write" },
			summary:
				"Save an earlier written skill's instructions and files as a new current version.",
			description:
				"Requires the current version number. Skills with a workflow use the existing test and adoption process.",
		})
		.input(
			SkillImproveInputSchema.pick({
				id: true,
				expectedRevision: true,
				premortem: true,
				skipPremortemReason: true,
			})
				.required({ expectedRevision: true })
				.extend({
					revision: z.number().int().positive(),
					tediId: z.string().min(1).optional(),
				}),
		)
		.output(
			z.object({
				entry: SkillEntrySchema,
				warnings: SkillMutationWarningsSchema,
			}),
		),

	proposeFromChat: oc
		.route({
			description:
				"Suggest a name, steps and changing inputs for a repeatable task from chat messages. Saves nothing.",
			method: "POST",
			path: "/skills/propose-from-chat",
			// An agent writes its own suggestion and saves it with record.
			mcp: { hidden: true },
			tags: ["cognitive"],
		})
		.input(SkillChatProposalInputSchema)
		.output(z.object({ proposal: SkillChatProposalSchema.nullable() })),

	record: oc
		.route({
			description:
				"Record a reusable skill with its instructions and metadata.",
			method: "POST",
			path: "/skills/record",
			tags: ["cognitive"],
		})
		.input(SkillRecordInputSchema)
		.output(
			z.object({
				entry: SkillEntrySchema,
				warnings: SkillMutationWarningsSchema,
			}),
		),

	improve: oc
		.route({
			description: "Propose improvements to an existing skill.",
			method: "POST",
			path: "/skills/improve",
			tags: ["cognitive"],
		})
		.input(SkillImproveInputSchema)
		.output(
			z.object({
				entry: SkillEntrySchema,
				warnings: SkillMutationWarningsSchema,
			}),
		),

	preview: oc
		.route({
			description: "Preview how a skill would run with the supplied inputs.",
			method: "POST",
			path: "/skills/preview",
			tags: ["cognitive"],
		})
		.input(
			z.object({
				// Either preview an update to an existing skill (id) or a fresh draft.
				id: z
					.string()
					.optional()
					.describe("Existing skill id — preview an update"),
				slug: z
					.string()
					.optional()
					.describe("Existing skill slug — preview an update"),
				title: z.string().optional(),
				description: z.string().optional(),
				content: z.string().optional().describe("Full procedure markdown"),
				files: z.record(z.string(), z.string()).optional(),
				domain: z.string().optional(),
				tediId: z.string().optional(),
				inputSchema: z.record(z.string(), z.unknown()).optional(),
				visibility: CognitiveVisibilitySchema.optional(),
				agentSkillsFormat: z.string().optional(),
				r2Path: z.string().optional(),
				appId: z.string().optional(),
				appSlug: z.string().optional(),
				toolIds: z.union([z.array(z.string()), z.string()]).optional(),
				toolSlugs: z.array(z.string()).optional(),
				summary: z.string().optional(),
				tags: z.union([z.array(z.string()), z.string()]).optional(),
				audience: z.array(z.string()).optional(),
				preconditions: SkillPreconditionsSchema.optional(),
				lifecycleState: SkillLifecycleStateSchema.optional(),
			}),
		)
		.output(
			z.object({
				valid: z.boolean(),
				errors: z.array(
					z.object({
						code: z.string(),
						message: z.string(),
						path: z.string().optional(),
					}),
				),
				warnings: z.array(
					z.object({
						code: z.string(),
						message: z.string(),
						path: z.string().optional(),
					}),
				),
				rendered: z.object({
					slug: z.string(),
					skillUri: z.string(),
					frontmatter: z.record(z.string(), JsonValueSchema),
					skillMd: z.string(),
					indexEntry: z.object({
						url: z.string(),
						digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
						frontmatter: z.record(z.string(), JsonValueSchema),
						archives: z
							.array(
								z.object({
									url: z.string(),
									mimeType: z.string(),
									digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
								}),
							)
							.optional(),
					}),
					resolvedToolIds: z.array(z.string()),
					files: z.record(z.string(), z.string()).optional(),
				}),
			}),
		),

	repair: oc
		.route({
			method: "POST",
			path: "/skills/repair",
			tags: ["cognitive"],
			summary: "Repair a stored skill and reconcile its manifest projections",
		})
		.input(
			z.object({
				id: z.string().optional(),
				slug: z.string().optional(),
				dryRun: z.boolean().optional().default(true),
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

	validate: oc
		.route({
			description: "Validate a skill definition and return any problems.",
			method: "POST",
			path: "/skills/validate",
			tags: ["cognitive"],
		})
		.input(
			z.strictObject({
				title: z.string().optional(),
				description: z.string().optional(),
				content: z.string().optional(),
				summary: z.string().optional(),
				files: z.record(z.string(), z.string()).optional(),
				appId: z.string().optional(),
				appSlug: z.string().optional(),
				toolSlugs: z.array(z.string()).optional(),
			}),
		)
		.output(
			z.object({
				valid: z.boolean(),
				errors: z.array(SkillValidationIssueSchema),
				warnings: z.array(SkillValidationIssueSchema),
			}),
		),
};
