import * as z from "zod";

export const SavedOutputDecisionSourceSchema = z.strictObject({
	kind: z.literal("output"),
	id: z.uuid(),
	revisionId: z.uuid(),
	title: z.string().trim().min(1).max(200).optional(),
});

export const RecommendationReviewSchema = z.object({
	recommendationWorkspaceId: z.uuid(),
	decisionSources: z
		.tuple([SavedOutputDecisionSourceSchema, SavedOutputDecisionSourceSchema])
		.refine(
			([recommendation, comparison]) => recommendation.id !== comparison.id,
		),
});

export const RecommendationAnswerSchema = z.enum(["yes", "no"]);
