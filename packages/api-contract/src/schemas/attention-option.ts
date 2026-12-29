import * as z from "zod";

/** Display-only choices; answering still uses the originating card's controls. */
export const AttentionDisplayOptionSchema = z.strictObject({
	id: z.string(),
	label: z.string(),
	consequence: z.string().nullable(),
	recommended: z.boolean().optional(),
});

/** A step only the person can take, such as signing in or giving consent. */
export const DeckOwnerTaskSchema = z.strictObject({
	presence: z.enum(["login", "mfa", "consent"]),
	steps: z.array(z.string().trim().min(1).max(1000)).min(1).max(20),
	estimatedMinutes: z.number().int().min(1).max(480),
});

/** The choices an ask carries in its own metadata. */
export const AttentionOfferedChoicesSchema = z.object({
	decisionCard: z
		.object({
			recommendedOptionId: z.string().optional(),
			options: z
				.array(
					z.object({
						id: z.string(),
						label: z.string(),
						body: z.string().optional(),
					}),
				)
				.max(8),
		})
		.optional(),
	suggestedAnswers: z.array(z.string()).max(8).optional(),
});
