import * as z from "zod";
import { MUSCLE_ORIGIN } from "../constants/enums";

export const KnowledgeEntryTypeSchema = z.enum([
	"insight",
	"pattern",
	"anti_pattern",
	"convention",
	"opinion",
	"decision",
]);
export type KnowledgeEntryType = z.infer<typeof KnowledgeEntryTypeSchema>;

export const CognitiveVisibilitySchema = z.enum(["private", "shared", "org"]);
export type CognitiveVisibility = z.infer<typeof CognitiveVisibilitySchema>;

export const MuscleMemoryOriginSchema = z.enum(MUSCLE_ORIGIN);
export type MuscleMemoryOrigin = z.infer<typeof MuscleMemoryOriginSchema>;

export const KnowledgeEntrySchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	tediId: z.string().nullable().optional(),
	domainId: z.string().nullable().optional(),
	title: z.string(),
	content: z.string(),
	entryType: KnowledgeEntryTypeSchema,
	sourceFactIds: z.array(z.string()).nullable().optional(),
	sourceCount: z.number(),
	confidence: z.number(),
	revision: z.number(),
	revisionReasoning: z.string().nullable().optional(),
	supersedesId: z.string().nullable().optional(),
	visibility: CognitiveVisibilitySchema,
	tags: z.array(z.string()).nullable().optional(),
	lastValidatedAt: z.string().nullable().optional(),
	createdAt: z.string().nullable().optional(),
	updatedAt: z.string().nullable().optional(),
});
export type KnowledgeEntry = z.infer<typeof KnowledgeEntrySchema>;
