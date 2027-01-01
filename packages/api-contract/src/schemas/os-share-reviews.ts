import * as z from "zod";

export const OsReviewCardSchema = z.object({
	id: z.string().trim().min(1).max(100),
	title: z.string().trim().min(1).max(240),
	url: z
		.string()
		.url()
		.refine(
			(value) => new URL(value).protocol === "https:",
			"Use an HTTPS evidence link",
		),
	relevance: z.string().max(4000),
	draft: z.string().max(8000),
	evidence: z
		.array(
			z.object({
				label: z.string().min(1).max(100),
				url: z
					.string()
					.url()
					.refine(
						(value) => new URL(value).protocol === "https:",
						"Use HTTPS evidence links",
					),
			}),
		)
		.max(20)
		.default([]),
	effort: z.enum(["low", "medium", "high"]),
	checks: z.array(z.string().max(1000)).max(20),
});
export const OsReviewFeedbackSchema = z.object({
	cardId: z.string(),
	reviewerId: z.string(),
	revision: z.number().int().positive(),
	decision: z.enum(["needs_checking", "edit", "skip", "ready"]),
	editedReply: z.string().max(8000),
	reason: z.string().max(4000),
	updatedAt: z.string(),
});
export const OsReviewBatchSchema = z.object({
	id: z.string().uuid(),
	shareId: z.string().uuid(),
	title: z.string(),
	sourceOutputId: z.string().uuid(),
	sourceRevisionId: z.string().uuid(),
	createdById: z.string(),
	createdAt: z.string(),
	cards: z.array(OsReviewCardSchema),
});
const OsGuestReviewPointSchema = OsReviewCardSchema.pick({
	id: true,
	title: true,
	url: true,
	relevance: true,
	evidence: true,
	checks: true,
});
export const OsGuestReviewBatchSchema = OsReviewBatchSchema.pick({
	id: true,
	title: true,
}).extend({
	cards: z.array(OsGuestReviewPointSchema),
});
export const OsGuestReviewSessionSchema = z.object({
	sessionToken: z.string().regex(/^[A-Za-z0-9_-]{20,128}$/),
});
export const OsGuestReviewCommentSchema = OsGuestReviewSessionSchema.extend({
	batchId: z.string().uuid(),
	cardId: z.string().min(1).max(100),
	expectedRevision: z.number().int().nonnegative(),
	comment: z.string().trim().min(1).max(4000),
}).strict();
export const OsGuestReviewDataSchema = z.object({
	batch: OsGuestReviewBatchSchema,
	feedback: z.array(OsReviewFeedbackSchema),
	preview: z.boolean(),
});
export type OsGuestReviewBatch = z.infer<typeof OsGuestReviewBatchSchema>;
export type OsReviewCard = z.infer<typeof OsReviewCardSchema>;
export type OsReviewBatch = z.infer<typeof OsReviewBatchSchema>;
export type OsReviewFeedback = z.infer<typeof OsReviewFeedbackSchema>;

/**
 * A named client's answer to one file of a client share. It belongs to the
 * exact version the share shows, so a later edit is never covered by it.
 */
export const OsClientShareResponseSchema = z.object({
	outputId: z.string().uuid(),
	revisionId: z.string().uuid(),
	email: z.string(),
	approved: z.boolean(),
	comment: z.string().max(4000),
	/** Counts the client's saves; send it back to change the answer. */
	revision: z.number().int().positive(),
	updatedAt: z.string(),
});
export const OsClientShareResponsesSchema = z.object({
	responses: z.array(OsClientShareResponseSchema),
	preview: z.boolean(),
});
export const OsClientShareRespondSchema = OsGuestReviewSessionSchema.extend({
	outputId: z.string().uuid(),
	revisionId: z.string().uuid(),
	expectedRevision: z.number().int().nonnegative(),
	approved: z.boolean(),
	comment: z.string().trim().max(4000),
})
	.strict()
	.refine((value) => value.approved || value.comment.length > 0);
export type OsClientShareResponse = z.infer<typeof OsClientShareResponseSchema>;
