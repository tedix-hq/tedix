import * as z from "zod";

const SourceVersionSchema = z.object({
	outputId: z.uuid(),
	revisionId: z.uuid(),
	revision: z.number().int().positive(),
	title: z.string(),
});

export const WorkspaceFileStandingSchema = SourceVersionSchema.extend({
	status: z.enum(["current", "replaced", "expired", "upcoming", "unclear"]),
	reason: z.string(),
	replacement: SourceVersionSchema.optional(),
	evidence: z.array(SourceVersionSchema.extend({ quote: z.string() })),
});

export type WorkspaceFileStanding = z.infer<typeof WorkspaceFileStandingSchema>;
