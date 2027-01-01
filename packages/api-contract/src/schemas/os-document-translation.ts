import * as z from "zod";

export const documentTranslationInput = z.strictObject({
	workspaceId: z.uuid(),
	sourceRevisionId: z.uuid().describe("The exact saved revision reviewed"),
	protectedNames: z.array(z.string().trim().min(1).max(200)).max(100),
	text: z
		.array(z.string().min(1).max(20_000))
		.min(1)
		.max(2_000)
		.describe(
			"Reviewed English text leaves in source order; layout and marks are inherited",
		),
});

export type DocumentTranslationInput = z.infer<typeof documentTranslationInput>;
