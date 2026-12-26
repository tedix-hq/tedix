import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import {
	SkillLifecycleStateSchema,
	SkillPortfolioBalanceSchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";

export const skillCatalogAuditProcedures = {
	portfolioBalance: oc
		.route({
			mcp: { tool: "get_skill_portfolio_balance", kind: "read" },
			method: "GET",
			path: "/skills/portfolio-balance",
			tags: ["cognitive"],
			summary: "Pace-layer portfolio balance vs the 75/20/5 healthy envelope",
			description:
				"Read-only distribution of non-archived skills across the innovation/differentiation/record pace layers vs the ~75/20/5 healthy envelope (record-heavy), with a mechanical stagnation flag: all-innovation = churn without compounding, all-record = rigidity without learning. Org-wide by default — org-scoped skills have no tediId and a tedi filter silently misses them.",
		})
		.input(
			z.object({
				tediId: z
					.string()
					.optional()
					.describe(
						"Restrict to one tedi's skills. Omit for the org-wide portfolio (recommended).",
					),
			}),
		)
		.output(SkillPortfolioBalanceSchema),

	auditLowQuality: oc
		.route({
			method: "POST",
			path: "/skills/audit-low-quality",
			tags: ["cognitive"],
			summary:
				"Audit active skills for low-quality crystallization or auto-bridge artifacts. A candidate that something still depends on lists its users in inUse and is never archived here.",
			mcp: { hidden: true, retired: true },
		})
		.input(
			z.object({
				tediId: z.string().optional(),
				appId: z.string().optional(),
				appSlug: z.string().optional().describe("Human-friendly app slug"),
				ownership: z
					.enum(["all", "baseline", "tedi-scoped"])
					.optional()
					.default("all")
					.describe(
						"Which ownership tier to audit. Baseline means tediId is null; tedi-scoped means tediId is set.",
					),
				slug: z
					.string()
					.optional()
					.describe("Optional exact skill slug for targeted review."),
				lifecycleStates: z
					.array(SkillLifecycleStateSchema)
					.optional()
					.default(["active"])
					.describe("Lifecycle states to audit."),
				maxSuccessCount: z
					.number()
					.min(0)
					.optional()
					.default(1)
					.describe("Maximum successful uses for the unproven-active rule."),
				minSlugLength: z
					.number()
					.min(1)
					.optional()
					.default(60)
					.describe("Minimum slug length for the sentence-slug rule."),
				orphanOlderThanDays: z
					.number()
					.min(1)
					.optional()
					.default(30)
					.describe("Age threshold for never-used orphan skills."),
				limit: z.number().min(1).max(200).optional().default(50),
				offset: z.number().min(0).optional().default(0),
				archive: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"Archive matched candidates. Requires slug or confirmBulkArchive.",
					),
				confirmBulkArchive: z
					.boolean()
					.optional()
					.default(false)
					.describe("Required for archive=true without an exact slug."),
			}),
		)
		.output(
			z.object({
				applied: z.boolean(),
				archivedCount: z.number(),
				candidates: z.array(
					z.object({
						inUse: z
							.array(z.string())
							.optional()
							.describe(
								"Who still depends on this skill. When present, the skill is not unused and was left in place.",
							),
						id: z.string(),
						title: z.string(),
						slug: z.string().nullable().optional(),
						description: z.string().nullable().optional(),
						tediId: z.string().nullable().optional(),
						appId: z.string().nullable().optional(),
						lifecycleState: SkillLifecycleStateSchema.nullable().optional(),
						visibility: CognitiveVisibilitySchema,
						successCount: z.number(),
						failureCount: z.number(),
						lastUsedAt: z.string().nullable().optional(),
						createdAt: z.string().nullable().optional(),
						updatedAt: z.string().nullable().optional(),
						score: z.number(),
						reasons: z.array(
							z.object({
								code: z.enum([
									"LONG_SENTENCE_SLUG",
									"ORPHANED_UNUSED",
									"UNPROVEN_ACTIVE",
									"WEAK_DESCRIPTION",
								]),
								note: z.string(),
							}),
						),
					}),
				),
				limit: z.number(),
				offset: z.number(),
				ownership: z.enum(["all", "baseline", "tedi-scoped"]),
				scanned: z.number(),
				total: z.number(),
				warnings: z.array(z.string()),
			}),
		),

	auditToolCoverage: oc
		.route({
			method: "GET",
			path: "/skills/audit-tool-coverage",
			tags: ["cognitive"],
			summary:
				"Read-only audit of skill-to-tool coverage, MCP tool metadata, and read-only outputSchema coverage.",
		})
		.input(
			z.object({
				appId: z.string().optional(),
				appSlug: z
					.string()
					.optional()
					.describe("Optional app slug for app-scoped tool coverage"),
				tediId: z
					.string()
					.optional()
					.describe("Optional tedi scope for skill filtering"),
				limit: z.number().int().min(1).max(500).optional(),
				summary: z
					.boolean()
					.optional()
					.default(false)
					.describe("Return counts only, omitting detailed entity lists."),
				includeExcludedTools: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"Include tools explicitly excluded from skill coverage in the coverage denominator.",
					),
			}),
		)
		.output(
			z.object({
				appId: z.string().nullable(),
				appSlug: z.string().nullable(),
				summaryOnly: z.boolean(),
				skillCount: z.number(),
				toolCount: z.number(),
				excludedToolCount: z.number(),
				coveredToolCount: z.number(),
				uncoveredToolCount: z.number(),
				skillsWithoutToolCoverage: z.array(
					z.object({
						id: z.string(),
						slug: z.string().nullable().optional(),
						title: z.string(),
						hasWorkflow: z.boolean(),
					}),
				),
				toolsWithoutSkillCoverage: z.array(
					z.object({
						id: z.string(),
						toolId: z.string(),
						title: z.string(),
						readOnly: z.boolean(),
						hasOutputSchema: z.boolean(),
					}),
				),
				readOnlyToolsMissingOutputSchema: z.array(
					z.object({
						id: z.string(),
						toolId: z.string(),
						title: z.string(),
					}),
				),
				skillsWithUnresolvedToolMetadata: z.array(
					z.object({
						id: z.string(),
						slug: z.string().nullable().optional(),
						title: z.string(),
						toolNames: z.array(z.string()),
					}),
				),
				warnings: z.array(z.string()),
			}),
		),
};
