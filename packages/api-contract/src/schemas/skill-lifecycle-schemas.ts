import * as z from "zod";
import { CognitiveVisibilitySchema } from "./knowledge-entry";

export const SkillLifecycleStateSchema = z.enum([
	"draft",
	"active",
	"proven",
	"crystallized",
	"stale",
	"archived",
]);
export type SkillLifecycleState = z.infer<typeof SkillLifecycleStateSchema>;

/**
 * Pace-layer classification (WS6): strategic role drives governance rigor.
 * Auto-derived from lifecycle at write time (draft/stale/archived →
 * innovation, active/proven → differentiation, crystallized → record);
 * manual override only via the human/operator force path.
 */
export const SkillPaceLayerSchema = z.enum([
	"innovation",
	"differentiation",
	"record",
]);
export type SkillPaceLayer = z.infer<typeof SkillPaceLayerSchema>;

/**
 * Optional catalog-only hierarchy. It deliberately excludes the skill slug:
 * moving a skill does not change its SEP-2640 resource identity.
 */
export const SkillFolderPathSchema = z
	.string()
	.min(1)
	.max(255)
	.regex(
		/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/,
		"Folder paths must be slash-separated lowercase kebab-case segments",
	);
export type SkillFolderPath = z.infer<typeof SkillFolderPathSchema>;

export const SkillPreconditionsSchema = z.object({
	requires: z.array(z.string()).optional(),
	notWhen: z.array(z.string()).optional(),
	validUntil: z.string().optional(),
	staleSince: z.string().optional(),
});
export type SkillPreconditions = z.infer<typeof SkillPreconditionsSchema>;

/** One declared use of a skill: who depends on it, in plain words. */
export const SkillUserSchema = z.object({
	key: z.string(),
	kind: z.enum([
		"local_runner",
		"schedule",
		"factory",
		"workspace",
		"owner_tedi",
	]),
	label: z.string(),
	factorySlug: z.string().nullable().optional(),
	/** Stored cron expression for `kind: "schedule"`; technical detail. */
	cron: z.string().nullable().optional(),
	lastSeenAt: z.string().nullable(),
	blocksArchive: z.boolean(),
});
export type SkillUser = z.infer<typeof SkillUserSchema>;

const SKILL_USED_BY_NOTE =
	"Who depends on this skill, declared by the users themselves. A skill read as plain rules leaves no run history, so check this list, not lastUsedAt or run counts, before calling a skill unused.";
export const SkillUsedBySchema = z
	.array(SkillUserSchema)
	.optional()
	.describe(SKILL_USED_BY_NOTE);

export const SkillSummarySchema = z.object({
	id: z.string(),
	title: z.string(),
	slug: z.string().nullable().optional(),
	summary: z.string().nullable().optional(),
	description: z.string().nullable().optional(),
	tags: z.array(z.string()).nullable().optional(),
	toolIds: z.array(z.string()).nullable().optional(),
	successCount: z.number(),
	revision: z.number(),
	audience: z.array(z.string()).nullable().optional(),
	appId: z.string().nullable().optional(),
	r2Path: z.string().nullable().optional(),
	lifecycleState: SkillLifecycleStateSchema.nullable().optional(),
	paceLayer: SkillPaceLayerSchema,
});
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

export const SkillPromotionCandidateSchema = SkillSummarySchema.extend({
	tediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	failureCount: z.number(),
	lastUsedAt: z.string().nullable().optional(),
	avgDurationMs: z.number().nullable().optional(),
	visibility: CognitiveVisibilitySchema,
	preconditions: SkillPreconditionsSchema.nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
/** Approval action type for "keep this flow draft as a skill". */
export const SKILL_DRAFT_PROMOTION_ACTION = "skill_draft_promotion";
/** Completed runs a flow draft needs before its owners can be asked. */
export const SKILL_DRAFT_PROMOTION_MIN_RUNS = 3;

export const RequestSkillDraftPromotionInputSchema = z.object({
	skillId: z.string().min(1),
	tediId: z.string().optional(),
	reason: z.string().trim().max(2000).optional(),
});

export const SkillDraftPromotionRequestSchema = z.object({
	approvalRequestId: z.string(),
	skillId: z.string(),
	status: z.string(),
	/** False when an earlier call already opened this request. */
	created: z.boolean(),
	completedRuns: z.number().int().min(0),
	runIds: z.array(z.string()),
	expiresAt: z.string(),
});
const SkillPortfolioLayerStatSchema = z.object({
	count: z.number().int().min(0),
	/** Share of the non-archived portfolio (0 when empty). */
	share: z.number().min(0).max(1),
	healthyShare: z.number().min(0).max(1),
	/** share − healthyShare; positive = over-weighted vs the envelope. */
	deviation: z.number().min(-1).max(1),
});

/**
 * Pace-layer portfolio balance (WS6): layer distribution vs the ~75/20/5
 * healthy envelope (record/differentiation/innovation), with a mechanical
 * stagnation flag — all-innovation = churn without compounding, all-record =
 * rigidity without learning.
 */
export const SkillPortfolioBalanceSchema = z.object({
	totalSkills: z.number().int().min(0),
	layers: z.object({
		innovation: SkillPortfolioLayerStatSchema,
		differentiation: SkillPortfolioLayerStatSchema,
		record: SkillPortfolioLayerStatSchema,
	}),
	healthyEnvelope: z.object({
		innovation: z.number(),
		differentiation: z.number(),
		record: z.number(),
	}),
	stagnation: z.boolean(),
	stagnationKind: z.enum(["all_innovation", "all_record"]).nullable(),
});
export type SkillPortfolioBalance = z.infer<typeof SkillPortfolioBalanceSchema>;
