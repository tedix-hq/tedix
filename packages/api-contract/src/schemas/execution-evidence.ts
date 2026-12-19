import * as z from "zod";

export const CompletionEvidenceStatusSchema = z.enum([
	"succeeded",
	"partial",
	"failed",
	"pending",
	"canceled",
]);
export type CompletionEvidenceStatus = z.infer<
	typeof CompletionEvidenceStatusSchema
>;

export const CompletionEvidenceSchema = z.object({
	operation: z.string().min(1),
	status: CompletionEvidenceStatusSchema,
	supportedClaims: z.array(z.string()),
	unsupportedClaims: z.array(z.string()),
	evidenceRefs: z.array(z.string()),
	providerConfirmation: z.string().trim().min(1).max(500).default("unknown"),
	target: z.string().nullable(),
	instruction: z.string().min(1),
	retry: z.object({
		key: z.string().min(1),
		attempts: z.number().int().nonnegative(),
		limit: z.number().int().positive(),
		blocked: z.boolean(),
		retryable: z.boolean(),
	}),
});
export type CompletionEvidence = z.infer<typeof CompletionEvidenceSchema>;
