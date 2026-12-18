import * as z from "zod";

/**
 * How a private workspace learns, as layered, versioned settings. Platform
 * defaults come from `MEMORY_POLICY_DEFAULTS`; an organization, a workspace
 * and a tedi each store a partial set of overrides. Bounds here are the
 * platform's safety floors: no layer can save a value outside them.
 * Consent to automatic memory stays with the workspace owner's mode.
 */
export const MEMORY_POLICY_LAYERS = [
	"organization",
	"workspace",
	"tedi",
] as const;
export const MemoryPolicyLayerSchema = z.enum(MEMORY_POLICY_LAYERS);
export type MemoryPolicyLayer = z.infer<typeof MemoryPolicyLayerSchema>;

export const MemoryPolicySourceSchema = z.enum([
	"platform",
	...MEMORY_POLICY_LAYERS,
]);
export type MemoryPolicySource = z.infer<typeof MemoryPolicySourceSchema>;

export const MEMORY_DEDUP_STRATEGIES = [
	"topic",
	"topic_or_wording",
	"similar_wording",
] as const;

const days = (min: number, max: number) => z.number().int().min(min).max(max);

export const MemoryPolicyExclusionSchema = z
	.string()
	.trim()
	.toLowerCase()
	.min(2)
	.max(60)
	.regex(/^[\p{L}\p{N}][\p{L}\p{N} '-]*$/u, "Use words, not patterns.");

export const MemoryPolicySchema = z.strictObject({
	/** Days an automatically saved lesson stays in recall. */
	retentionDays: days(1, 365),
	/** Lessons in recall at once; more are refused, none are removed. */
	activeNoteLimit: days(1, 100),
	/** How far back the Brief's change digest reaches, and how many it lists. */
	digestDays: days(1, 30),
	digestLimit: days(1, 100),
	/** Sources that may propose or save lessons. Any layer can turn one off. */
	learnFromRunReports: z.boolean(),
	learnFromOwnerChat: z.boolean(),
	/** Sources whose lessons wait for review even in Automatic mode. Any layer can require it. */
	reviewRunReports: z.boolean(),
	reviewOwnerChat: z.boolean(),
	/** Renew a lesson that new evidence repeats, at most once per this many days; 0 never renews. */
	consolidationDays: days(0, 90),
	minLessonChars: days(8, 280),
	maxLessonChars: days(8, 280),
	/** How much of a finished run's result a lesson must be quoted from. */
	resultExcerptChars: days(500, 8000),
	/** Words that keep a lesson out of memory, in addition to the platform's. Layers add to each other. */
	extraExclusions: z.array(MemoryPolicyExclusionSchema).max(30),
	dedupStrategy: z.enum(MEMORY_DEDUP_STRATEGIES),
	/** Extra guidance for the run report's “Suggested lesson” line. */
	extractionGuidance: z.string().trim().max(600),
});
export type MemoryPolicy = z.infer<typeof MemoryPolicySchema>;
export type MemoryPolicyField = keyof MemoryPolicy;

export const MEMORY_POLICY_DEFAULTS: MemoryPolicy = {
	retentionDays: 90,
	activeNoteLimit: 40,
	digestDays: 7,
	digestLimit: 40,
	learnFromRunReports: true,
	learnFromOwnerChat: true,
	reviewRunReports: false,
	reviewOwnerChat: false,
	consolidationDays: 0,
	minLessonChars: 8,
	maxLessonChars: 280,
	resultExcerptChars: 4000,
	extraExclusions: [],
	dedupStrategy: "topic_or_wording",
	extractionGuidance: "",
};

export const MEMORY_POLICY_FIELDS = Object.keys(
	MEMORY_POLICY_DEFAULTS,
) as MemoryPolicyField[];

export const MemoryPolicyOverridesSchema = MemoryPolicySchema.partial();
export type MemoryPolicyOverrides = z.infer<typeof MemoryPolicyOverridesSchema>;

export const MemoryPolicyRevisionSchema = z.object({
	revisionId: z.string(),
	revision: z.number().int().positive(),
	overrides: MemoryPolicyOverridesSchema,
	changeSummary: z.string().nullable(),
	rollbackOfRevisionId: z.string().nullable(),
	createdBy: z.string(),
	createdAt: z.string(),
});
export type MemoryPolicyRevision = z.infer<typeof MemoryPolicyRevisionSchema>;

const scopeInput = {
	workspaceId: z.uuid(),
	tediId: z.string().min(1).max(128).optional(),
};

export const MemoryPolicyReadInputSchema = z.strictObject(scopeInput);

export const MemoryPolicyViewSchema = z.object({
	defaults: MemoryPolicySchema,
	effective: MemoryPolicySchema,
	/** Which layers set each effective value; `["platform"]` when none did. */
	sources: z.record(z.string(), z.array(MemoryPolicySourceSchema)),
	layers: z.array(
		z.object({
			layer: MemoryPolicyLayerSchema,
			scopeId: z.string(),
			revision: z.number().int().nonnegative(),
			overrides: MemoryPolicyOverridesSchema,
			canEdit: z.boolean(),
			history: z.array(MemoryPolicyRevisionSchema),
		}),
	),
});
export type MemoryPolicyView = z.infer<typeof MemoryPolicyViewSchema>;

const layerTarget = {
	...scopeInput,
	layer: MemoryPolicyLayerSchema,
	/** The layer's revision this change was made from; a newer one is a conflict. */
	expectedRevision: z.number().int().nonnegative(),
};

export const MemoryPolicySaveInputSchema = z.strictObject({
	...layerTarget,
	/** The layer's complete overrides. Leave a field out to inherit it. */
	overrides: MemoryPolicyOverridesSchema,
	changeSummary: z.string().trim().max(300).optional(),
});

export const MemoryPolicyRollbackInputSchema = z.strictObject({
	...layerTarget,
	revisionId: z.string().min(1).max(128),
});

export const MemoryPolicySaveResultSchema = z.object({
	layer: MemoryPolicyLayerSchema,
	scopeId: z.string(),
	revisionId: z.string(),
	revision: z.number().int().positive(),
});
