import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { cognitiveRouter } from "@tedix/api-contract/contracts/cognitive";
import * as z from "zod";
import { CognitiveVisibilitySchema } from "@tedix/api-contract/schemas/knowledge-entry";
import { SkillEntrySchema } from "@tedix/api-contract/schemas/cognitive";
import {
	SkillUsedBySchema,
	SkillFolderPathSchema,
	SkillLifecycleStateSchema,
	SkillPortfolioBalanceSchema,
	SkillPreconditionsSchema,
	SkillSummarySchema,
} from "@tedix/api-contract/schemas/skill-lifecycle-schemas";
import {
	SkillMoveToTediInputSchema,
	SkillMoveToTediResultSchema,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import {
	SkillValidationIssueSchema,
	SkillMutationWarningsSchema,
	SkillRecordInputSchema,
	SkillImproveInputSchema,
} from "@tedix/api-contract/schemas/cognitive-skills";
import { createSkillWorkshopProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workshop";
import { createSkillWorkflowProcedures } from "@tedix/api-contract/contracts/cognitive-skills-workflows";

const skillWorkshopProcedures = createSkillWorkshopProcedures();

export const skillsContract = cognitiveRouter("skills").router({
	listWorkspaceDraftProposals:
		skillWorkshopProcedures.listWorkspaceDraftProposals,
	getWorkspaceDraftProposal: skillWorkshopProcedures.getWorkspaceDraftProposal,
	withdrawWorkspaceDraftProposal:
		skillWorkshopProcedures.withdrawWorkspaceDraftProposal,
	getWorkspaceDraftGrant: skillWorkshopProcedures.getWorkspaceDraftGrant,
	setWorkspaceDraftGrant: skillWorkshopProcedures.setWorkspaceDraftGrant,
	proposeWorkspaceRevision: skillWorkshopProcedures.proposeWorkspaceRevision,

	record: oc
		.route({ method: "POST", path: "/skills/record", tags: ["cognitive"] })
		.input(SkillRecordInputSchema)
		.output(
			z.object({
				entry: SkillEntrySchema,
				warnings: SkillMutationWarningsSchema,
			}),
		),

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
				"Owner/admin only. Restore the saved lifecycle, content, pace layer and schedule policy of an unchanged archive. Refuses legacy archives with no complete saved state.",
		})
		.input(SkillImproveInputSchema.pick({ id: true }))
		.output(z.object({ entry: SkillEntrySchema })),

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

	improve: oc
		.route({ method: "POST", path: "/skills/improve", tags: ["cognitive"] })
		.input(SkillImproveInputSchema)
		.output(
			z.object({
				entry: SkillEntrySchema,
				warnings: SkillMutationWarningsSchema,
			}),
		),

	proposeWorkshop: skillWorkshopProcedures.proposeWorkshop,
	mineCandidates: skillWorkshopProcedures.mineCandidates,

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

	proposeWorkflowImprovement:
		skillWorkshopProcedures.proposeWorkflowImprovement,
	inspectWorkflowImprovement:
		skillWorkshopProcedures.inspectWorkflowImprovement,
	activateWorkflowImprovement:
		skillWorkshopProcedures.activateWorkflowImprovement,
	inspectWorkshop: skillWorkshopProcedures.inspectWorkshop,
	reviseWorkshop: skillWorkshopProcedures.reviseWorkshop,
	applyWorkshop: skillWorkshopProcedures.applyWorkshop,
	rejectWorkshop: skillWorkshopProcedures.rejectWorkshop,
	quarantineWorkshop: skillWorkshopProcedures.quarantineWorkshop,

	delete: oc
		.route({ method: "POST", path: "/skills/delete", tags: ["cognitive"] })
		.input(z.object({ id: z.string() }))
		.output(z.object({ success: z.boolean() })),

	get: oc
		.route({
			method: "GET",
			path: "/skills/get",
			tags: ["cognitive"],
			summary: "Get an organization skill by ID",
		})
		.input(z.object({ id: z.string() }))
		.output(
			z.object({
				entry: SkillEntrySchema.nullable(),
				usedBy: SkillUsedBySchema,
			}),
		),

	move: oc
		.route({
			method: "POST",
			path: "/skills/move",
			tags: ["cognitive"],
			summary: "Move a skill within the catalog hierarchy",
		})
		.input(
			z.object({
				id: z.string(),
				folderPath: SkillFolderPathSchema.nullable().describe(
					"Destination catalog folder, or null for the catalog root. The immutable skill slug and URI are preserved.",
				),
			}),
		)
		.output(z.object({ entry: SkillEntrySchema })),

	moveToTedi: oc
		.route({
			method: "POST",
			path: "/skills/move-to-tedi",
			tags: ["cognitive"],
			summary: "Move a skill and its schedule to another tedi",
			description:
				"Transfers ownership of a skill to another active tedi in the same organization and moves its schedule with it (cron, enabled state, next run, revision and app bindings stay). Defaults to a dry run that reports every check: target active, no run in flight, the target's gateway access and the `tedi` namespace the skill's manifest declares, and owner consent that would not carry over. A real move is refused while any check fails. It writes one audit event naming the previous owner; moving the skill back with the returned rollback call reverses it.",
			mcp: {
				tool: "move_skill_to_tedi",
				kind: "write",
				scope: "mcp:skills.admin",
			},
		})
		.input(SkillMoveToTediInputSchema)
		.output(SkillMoveToTediResultSchema),

	listByOrg: oc
		.route({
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
				// Strict: see skillsContract.find — a silently dropped filter on a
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
				// Strict: see skillsContract.find — a silently dropped filter on a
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
			method: "POST",
			path: "/skills/list-summaries-by-apps",
			tags: ["cognitive"],
			mcp: { scope: "mcp:skills.read" },
		})
		.input(
			z.object({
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

	requestDraftPromotion: skillWorkshopProcedures.requestDraftPromotion,
	listPromotionCandidates: skillWorkshopProcedures.listPromotionCandidates,

	auditLowQuality: oc
		.route({
			method: "POST",
			path: "/skills/audit-low-quality",
			tags: ["cognitive"],
			summary:
				"Audit active skills for low-quality crystallization or auto-bridge artifacts. A candidate that something still depends on lists its users in inUse and is never archived here.",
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

	getForMcp: oc
		.route({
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
				unchanged: z.literal(true).optional(),
			}),
		),

	find: oc
		.route({ method: "POST", path: "/skills/find", tags: ["cognitive"] })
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

	usage: oc
		.route({ method: "POST", path: "/skills/usage", tags: ["cognitive"] })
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

	preview: oc
		.route({ method: "POST", path: "/skills/preview", tags: ["cognitive"] })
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
				limit: z.number().min(1).max(500).optional(),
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

	promote: skillWorkshopProcedures.promote,

	...createSkillWorkflowProcedures(),

	validate: oc
		.route({ method: "POST", path: "/skills/validate", tags: ["cognitive"] })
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
});
