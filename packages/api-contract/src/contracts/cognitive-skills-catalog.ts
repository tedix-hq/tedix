import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { SkillEntrySchema } from "@tedix/api-contract/schemas/cognitive";
import { SkillToolStatusSchema } from "@tedix/api-contract/schemas/mcp-governance";
import {
	SkillImproveInputSchema,
	SkillMutationWarningsSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import {
	SkillFolderPathSchema,
	SkillLifecycleStateSchema,
	SkillSummarySchema,
	SkillUsedBySchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";

export const skillCatalogProcedures = {
	archive: oc
		.route({
			mcp: { tool: "archive_skill", kind: "write" },
			method: "POST",
			path: "/skills/archive",
			tags: ["cognitive"],
			summary: "Archive a skill",
			description:
				"Owner/admin only. Preserve the skill and its prior state, and pause its timer. Name any affected users through acknowledgeUsedBy.",
		})
		.input(SkillImproveInputSchema.pick({ id: true, acknowledgeUsedBy: true }))
		.output(z.object({ entry: SkillEntrySchema })),

	restore: oc
		.route({
			mcp: { tool: "restore_skill", kind: "write" },
			method: "POST",
			path: "/skills/restore",
			tags: ["cognitive"],
			summary: "Restore an archived skill",
			description:
				"Owner/admin only. Restore the saved lifecycle, content, pace layer and schedule policy of an unchanged archive. Refuses legacy archives with no complete saved state. Tools that no longer exist do not block the restore; they are named in warnings.",
		})
		.input(SkillImproveInputSchema.pick({ id: true }))
		.output(
			z.object({
				entry: SkillEntrySchema,
				warnings: SkillMutationWarningsSchema,
			}),
		),

	archiveMany: oc
		.route({
			mcp: { tool: "archive_skills", kind: "write" },
			method: "POST",
			path: "/skills/archive-many",
			tags: ["cognitive"],
			summary: "Archive several skills",
			description:
				"Owner/admin only. Archives up to 50 skills sequentially; each completed archive remains applied if a later skill fails. Repeating an archive is safe.",
		})
		.input(
			z.object({
				skills: z
					.array(
						SkillImproveInputSchema.pick({ id: true, acknowledgeUsedBy: true }),
					)
					.min(1)
					.max(50),
			}),
		)
		.output(z.object({ entries: z.array(SkillEntrySchema) })),

	delete: oc
		.route({
			description: "Delete a skill by ID.",
			method: "POST",
			path: "/skills/delete",
			tags: ["cognitive"],
		})
		.input(z.object({ id: z.string() }))
		.output(z.object({ success: z.boolean() })),

	get: oc
		.route({
			method: "GET",
			path: "/skills/get",
			tags: ["cognitive"],
			summary: "Get an organization skill by ID",
		})
		.input(
			z.object({
				id: z.string(),
				consentForTedi: z.string().min(1).max(128).optional(),
				expectedSkillRevision: z.number().int().positive().optional(),
			}),
		)
		.output(
			z.object({
				entry: SkillEntrySchema.nullable(),
				usedBy: SkillUsedBySchema,
				toolStatuses: z.array(SkillToolStatusSchema).optional(),
			}),
		),

	listByOrg: oc
		.route({
			description: "List skills belonging to an organization.",
			method: "GET",
			path: "/skills/list-by-org",
			tags: ["cognitive"],
		})
		.input(
			z
				.object({
					limit: z.number().int().min(1).max(200).optional(),
					offset: z.number().optional(),
					query: z
						.string()
						.trim()
						.max(120)
						.optional()
						.describe(
							"Optional title, slug, description, or folder-path search",
						),
					folderPath: SkillFolderPathSchema.nullable()
						.optional()
						.describe(
							"Filter by catalog folder. Null selects the root; omit to search all folders.",
						),
					recursive: z
						.boolean()
						.optional()
						.describe("Include descendant folders when folderPath is set"),
					visibility: CognitiveVisibilitySchema.optional(),
					appId: z.string().optional(),
					domain: z.string().optional().describe("Filter by domain name"),
					tediId: z.string().optional().describe("Filter by tedi ID"),
					excludeImprovements: z
						.boolean()
						.optional()
						.describe(
							"Exclude workflow improvement copies before counting and paginating",
						),
					improvementsOf: z
						.string()
						.optional()
						.describe("Only workflow improvements of this canonical skill"),
					excludeArchived: z
						.boolean()
						.optional()
						.describe("Exclude archived skills before counting and paginating"),
					excludeDrafts: z
						.boolean()
						.optional()
						.describe(
							"Exclude draft skills before counting and paginating, keeping only active, proven, crystallized, or stale ones",
						),
					catalogView: z
						.enum(["reusable", "lessons", "scripts"])
						.optional()
						.describe(
							"Skills library filter, applied before counting and paging",
						),
					lifecycleState: SkillLifecycleStateSchema.optional().describe(
						"Filter by lifecycle state",
					),
					summary: z
						.boolean()
						.optional()
						.describe(
							"Compact projection for agent context budgets: truncates `content` to a short preview (marked with a read_skill pointer) and nulls `files`. Use read_skill for the full SKILL.md once you know which skill you need.",
						),
				})
				// Strict: see find — a silently dropped filter on a
				// collection read reads as an honest empty scope to the caller.
				.strict(),
		)
		.output(
			z.object({
				entries: z.array(SkillEntrySchema),
				total: z.number(),
			}),
		),

	listByApp: oc
		.route({
			description: "List the skills attached to one app.",
			method: "GET",
			path: "/skills/list-by-app",
			tags: ["cognitive"],
		})
		.input(
			z
				.object({
					appId: z.string().optional(),
					appSlug: z.string().optional().describe("Human-friendly app slug"),
					tediId: z
						.string()
						.optional()
						.describe("Caller tedi ID for personalized skill resolution"),
					summaryOnly: z.boolean().optional(),
					slugs: z
						.array(z.string())
						.min(1)
						.max(50)
						.optional()
						.describe("Exact app-scoped skill slugs to return"),
					lifecycleState: SkillLifecycleStateSchema.optional().describe(
						"Filter by lifecycle state",
					),
					limit: z.number().int().min(1).max(200).optional(),
				})
				// Strict: see find — a silently dropped filter on a
				// collection read reads as an honest empty scope to the caller.
				.strict(),
		)
		.output(
			z.object({
				skills: z.array(SkillEntrySchema),
				summaries: z.array(SkillSummarySchema).optional(),
			}),
		),

	/**
	 * Batched {@link listByApp} for surfaces that enrich many apps at once.
	 *
	 * The MCP aggregate rebuild enriches ~40 apps and was issuing one
	 * `listByApp` per app. Each apps/api invocation pays a per-isolate startup
	 * cost, so that fan-out blew client timeouts.
	 * `summaryOnly` is implied — the fan-out only ever wanted summaries.
	 */
	listSummariesByApps: oc
		.route({
			description: "List compact skill summaries for the requested apps.",
			method: "POST",
			path: "/skills/list-summaries-by-apps",
			tags: ["cognitive"],
			mcp: { scope: "mcp:skills.read" },
		})
		.input(
			z.strictObject({
				appIds: z.array(z.string()).min(1).max(200),
				tediId: z
					.string()
					.optional()
					.describe("Caller tedi ID for personalized skill resolution"),
				lifecycleState: SkillLifecycleStateSchema.optional(),
				limit: z
					.number()
					.int()
					.min(1)
					.max(200)
					.optional()
					.describe("Per-app cap, not a total cap"),
			}),
		)
		.output(
			z.object({
				// Keyed by appId. Every requested id is present; apps with no
				// readable skills map to an empty array, so a caller can tell
				// "none" from "not asked for" without a second lookup.
				summariesByApp: z.record(z.string(), z.array(SkillSummarySchema)),
			}),
		),

	getForMcp: oc
		.route({
			description: "Read a skill by ID or slug and get its MCP metadata.",
			method: "GET",
			path: "/skills/get-for-mcp",
			tags: ["cognitive"],
		})
		.input(
			z.object({
				id: z.string().optional(),
				slug: z.string().optional(),
				tediId: z.string().optional(),
				ifActiveRevision: z
					.object({ id: z.string(), revision: z.number().int() })
					.optional()
					.describe(
						"Return unchanged when the readable skill is still active at this ID and revision.",
					),
			}),
		)
		.output(
			z.object({
				entry: SkillEntrySchema.nullable(),
				usedBy: SkillUsedBySchema,
				hint: z.string().optional(),
				unchanged: z.literal(true).optional(),
			}),
		),

	find: oc
		.route({
			description: "Search for skills that match a task or query.",
			method: "POST",
			path: "/skills/find",
			tags: ["cognitive"],
		})
		.input(
			z
				.object({
					query: z
						.string()
						.min(1)
						.describe("Search by title/description/content"),
					tediId: z
						.string()
						.optional()
						.describe("Caller tedi ID for visibility filtering"),
					appId: z
						.string()
						.optional()
						.describe("Scope search to a specific app"),
					limit: z.number().int().min(1).max(50).optional(),
					summary: z
						.boolean()
						.optional()
						.describe(
							"Default true: entries carry a truncated content preview (marked with a fetch pointer) and null files, keeping broad searches inside agent context budgets. Pass false for full SKILL.md bodies.",
						),
				})
				// Strict: a dropped filter on a collection read is indistinguishable
				// from an honest empty scope, so an undeclared key must fail loudly
				// rather than return an unfiltered page.
				.strict(),
		)
		.output(z.object({ entries: z.array(SkillEntrySchema) })),
};
