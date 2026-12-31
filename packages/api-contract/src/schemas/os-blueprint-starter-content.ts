import * as z from "zod";

export const OsBlueprintStarterContentSchema = z
	.strictObject({
		documents: z
			.array(
				z.strictObject({
					title: z.string().trim().min(1).max(200),
					text: z.string().trim().min(1).max(20_000),
				}),
			)
			.max(10),
		tasks: z.array(z.string().trim().min(1).max(200)).max(25),
	})
	.refine(({ documents, tasks }) => documents.length + tasks.length > 0)
	.describe(
		"Reviewed starter text only. Use '- [ ]' lines for checklist items. Remove names, dates, and private details from the text before saving. Tasks carry titles only.",
	);

export const OsBlueprintStarterSetupSchema = z.strictObject({
	revisionId: z.uuid().describe("Template revision reviewed before creation"),
	startDate: z.iso.date(),
	buddy: z
		.string()
		.trim()
		.min(1)
		.max(120)
		.regex(/^[^\r\n]+$/)
		.describe("Buddy display name for this workspace; grants no access"),
});

export type OsBlueprintStarterContent = z.infer<
	typeof OsBlueprintStarterContentSchema
>;
export type OsBlueprintStarterSetup = z.infer<
	typeof OsBlueprintStarterSetupSchema
>;
