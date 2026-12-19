import * as z from "zod";
import {
	MemoryReviewStatusSchema,
	MemoryUsePolicySchema,
	PrioritySchema,
	VisibilitySchema,
} from "./memory-graph";

export const MemoryGraphReviewInputSchema = z
	.object({
		factId: z.string().min(1).describe("Fact to review"),
		tediId: z
			.string()
			.optional()
			.describe(
				"Tedi performing the review; injected by aggregate tedi tools.",
			),
		reviewStatus: MemoryReviewStatusSchema.optional(),
		usePolicy: MemoryUsePolicySchema.optional(),
		priority: PrioritySchema.optional(),
		visibility: VisibilitySchema.optional(),
		topicKey: z.string().min(1).optional(),
		archived: z
			.boolean()
			.optional()
			.describe("Set true to soft-archive the fact, false to unarchive it."),
		reason: z
			.string()
			.trim()
			.min(1)
			.max(2000)
			.optional()
			.describe("Short audit reason for the lifecycle update."),
	})
	.refine(
		(input) =>
			input.reviewStatus !== undefined ||
			input.usePolicy !== undefined ||
			input.priority !== undefined ||
			input.visibility !== undefined ||
			input.topicKey !== undefined ||
			input.archived !== undefined ||
			input.reason !== undefined,
		{
			message: "Provide at least one lifecycle field",
			path: ["reviewStatus"],
		},
	);
