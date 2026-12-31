import * as z from "zod";
import { MUSCLE_KIND } from "../constants/enums";
import { JsonValueSchema } from "./common";
import {
	CognitiveVisibilitySchema,
	MuscleMemoryOriginSchema,
} from "./knowledge-entry";
import {
	SkillFolderPathSchema,
	SkillLifecycleStateSchema,
	SkillPaceLayerSchema,
	SkillPreconditionsSchema,
} from "./skill-lifecycle-schemas";

export const MuscleMemoryKindSchema = z.enum(MUSCLE_KIND);

export const SkillEntrySchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string().nullable().optional(),
	/**
	 * Provenance: the tedi that PROPOSED this entry (disposer separation).
	 * The DB column rides every skill_entries row the listing endpoints return
	 * verbatim, and the MCP edge validates structuredContent against this schema
	 * with additionalProperties:false — an unlisted column here hard-fails the
	 * whole tool call (this one broke list_skills_by_org/find_skills live).
	 */
	proposedByTediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	title: z.string(),
	slug: z.string().nullable().optional(),
	folderPath: SkillFolderPathSchema.nullable().optional(),
	description: z.string().nullable().optional(),
	content: z.string(),
	/** Optional supporting files for folder-style skills (SEP-2640 directory model). */
	files: z.record(z.string(), z.string()).nullable().optional(),
	inputSchema: z.record(z.string(), JsonValueSchema).nullable().optional(),
	successCount: z.number(),
	failureCount: z.number(),
	lastUsedAt: z
		.string()
		.nullable()
		.optional()
		.describe(
			"When the skill last ran. Reading its text is not counted, so an old or empty value does not mean the skill is unused: read the skill and check usedBy before archiving it.",
		),
	avgDurationMs: z.number().nullable().optional(),
	revision: z.number(),
	revisionReasoning: z.string().nullable().optional(),
	supersedesId: z.string().nullable().optional(),
	sourceSkillId: z.string().nullable().optional(),
	sourceRevision: z.number().nullable().optional(),
	improvementAdoption: z
		.object({
			activatedIntoRevision: z.number().int().positive(),
			certificationRunId: z.string().nullable(),
			adoptedAt: z.string().nullable(),
			reason: z.string().nullable(),
		})
		.nullable()
		.optional(),
	visibility: CognitiveVisibilitySchema,
	agentSkillsFormat: z.string().nullable().optional(),
	r2Path: z.string().nullable().optional(),
	appId: z.string().nullable().optional(),
	toolIds: z.array(z.string()).nullable().optional(),
	/** Executable-skill MCP namespace → app id, derived on every content write. */
	mcpAppBindings: z.record(z.string(), z.string()).nullable().optional(),
	/**
	 * Code Mode namespaces or `namespace.tool` callables named by the SKILL.md
	 * frontmatter `tools` key. Read from `content` when listing, never stored,
	 * so summary listings keep it after `content` is truncated.
	 */
	tools: z.array(z.string()).optional(),
	declaresReadOnly: z
		.literal(true)
		.optional()
		.describe("The skill's own declaration that it changes nothing."),
	summary: z.string().nullable().optional(),
	tags: z.array(z.string()).nullable().optional(),
	audience: z.array(z.string()).nullable().optional(),
	preconditions: SkillPreconditionsSchema.nullable().optional(),
	lifecycleState: SkillLifecycleStateSchema.nullable().optional(),
	/** Crystallized skill recorded a failure — flagged for human review. */
	/** What the skill was when it was archived; null outside the archive. */
	archivedFrom: z
		.object({
			lifecycleState: z.enum([
				"draft",
				"active",
				"proven",
				"crystallized",
				"stale",
			]),
			revision: z.number().int(),
			content: z.string().optional(),
			paceLayer: SkillPaceLayerSchema.optional(),
		})
		.nullable()
		.optional(),
	reviewFlaggedAt: z.string().nullable().optional(),
	reviewFlagReason: z.string().nullable().optional(),
	/** Pace layer — auto-derived from lifecycle and always persisted. */
	paceLayer: SkillPaceLayerSchema,
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type SkillEntry = z.infer<typeof SkillEntrySchema>;

export const MuscleMemorySchema = z.object({
	id: z.string(),
	tediId: z.string(),
	organizationId: z.string(),
	kind: MuscleMemoryKindSchema,
	name: z.string(),
	description: z.string().nullable().optional(),
	r2Path: z.string().nullable().optional(),
	usageCount: z.number(),
	successCount: z.number(),
	failureCount: z.number(),
	lastUsedAt: z.string().nullable().optional(),
	origin: MuscleMemoryOriginSchema,
	version: z.number().default(1),
	sourceSkillId: z.string().nullable().optional(),
	codeModule: z.string().nullable().optional(),
	allowedNamespaces: z.array(z.string()).nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});

export const WorkspaceSkillDraftTargetSchema = z
	.object({
		workspaceId: z.string().uuid(),
		resourceId: z.string().uuid(),
	})
	.strict();

export const WorkspaceSkillDraftGrantReadInputSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		memberId: z.string().min(1).optional(),
	}).strict();

export const WorkspaceSkillDraftGrantSchema = z.object({
	memberId: z.string(),
	workspaceId: z.string().uuid(),
	resourceId: z.string().uuid(),
	skillId: z.string(),
	enabled: z.boolean(),
	expiresAt: z.string().datetime(),
});

export const WorkspaceSkillDraftGrantInputSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		memberId: z.string().min(1),
		enabled: z.boolean(),
		expiresAt: z.string().datetime(),
	}).strict();

/**
 * Every input that saves a skill's files refuses a `SKILL.md` among them, in
 * every validation mode: readers take the instructions and the capability
 * manifest from `content`, so a second copy would be saved and ignored.
 */
export function withoutSkillDoc<T extends z.ZodType<Record<string, string>>>(
	files: T,
) {
	return files.refine((value) => !Object.hasOwn(value, "SKILL.md"), {
		message: "SKILL.md goes in content, not files",
	});
}

export const WorkspaceSkillDraftInputSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		requestId: z.string().uuid(),
		expectedSourceRevision: z.number().int().min(1),
		content: z.string().min(1).max(200_000),
		files: withoutSkillDoc(
			z.record(z.string(), z.string().max(500_000)),
		).optional(),
		reason: z.string().min(8).max(2000),
	}).strict();

export const WorkspaceSkillDraftResultSchema = z.object({
	proposal: z.object({
		id: z.string().uuid(),
		memberId: z.string(),
		skillId: z.string(),
		sourceRevision: z.number().int(),
		baseContent: z.string(),
		baseFiles: z.record(z.string(), z.string()).nullable(),
		content: z.string(),
		files: z.record(z.string(), z.string()).nullable(),
		reason: z.string(),
		createdAt: z.string(),
		status: z.enum(["pending", "withdrawn"]),
		withdrawnAt: z.string().nullable(),
	}),
	workspaceId: z.string().uuid(),
	resourceId: z.string().uuid(),
	humanActivationRequired: z.literal(true),
	canWithdraw: z.boolean(),
});

export const WorkspaceSkillDraftProposalRefSchema =
	WorkspaceSkillDraftTargetSchema.extend({
		proposalId: z.string().uuid(),
	}).strict();
export const WorkspaceSkillDraftListSchema = z.object({
	proposals: z.array(
		z.object({
			id: z.string().uuid(),
			memberId: z.string(),
			sourceRevision: z.number().int(),
			reason: z.string(),
			createdAt: z.string(),
			status: z.enum(["pending", "withdrawn"]),
		}),
	),
});
