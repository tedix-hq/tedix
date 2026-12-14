import { z } from "zod";

export const CmsGenerationInputSchema = z.discriminatedUnion("modality", [
	z.strictObject({
		modality: z.literal("text"),
		orgSlug: z.string().min(1).max(200),
		system: z.string().min(1).max(256_000),
		prompt: z.string().min(1).max(256_000),
	}),
	z.strictObject({
		modality: z.literal("image"),
		orgSlug: z.string().min(1).max(200),
		jobId: z.string().min(1).max(300),
		prompt: z.string().min(1).max(256_000),
		model: z.string().trim().min(1).max(300).optional(),
		aspectRatio: z.string().regex(/^\d{1,2}:\d{1,2}$/),
	}),
]);

export type CmsGenerationInput = z.infer<typeof CmsGenerationInputSchema>;
export type CmsGenerationResult =
	| { modality: "text"; model: string; text: string }
	| { modality: "image"; model: string; mimeType: string; dataBase64: string };
