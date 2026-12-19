import * as z from "zod";

export const GenerateBlogPostInput = z.object({
	keyword: z.string().min(1).describe("Focus keyword or topic"),
	wordCount: z
		.number()
		.int()
		.min(200)
		.max(8000)
		.default(1200)
		.describe("Target word count"),
	language: z
		.string()
		.min(2)
		.default("en")
		.describe("Language code or language name"),
	market: z.string().min(2).default("global").describe("Target market"),
	competitorContent: z
		.array(
			z.object({
				url: z.string(),
				title: z.string().optional(),
				markdown: z.string(),
			}),
		)
		.default([])
		.describe("Competitor/reference markdown for grounding"),
	contentGenerationInstruction: z
		.string()
		.default("")
		.describe("Brand/editorial instructions for the generated article"),
	collection: z
		.string()
		.default("posts")
		.describe("Target collection when createDraft is true"),
	createDraft: z
		.boolean()
		.default(false)
		.describe("Create a draft content item in Emdash after generation"),
	status: z
		.enum(["draft"])
		.default("draft")
		.describe(
			"Initial status. Emdash creates drafts; publish later with cms_*.content_publish.",
		),
	slug: z
		.string()
		.optional()
		.describe("Override generated slug when creating/returning content"),
	locale: z.string().optional().describe("Locale for the created item"),
	seoTitle: z
		.string()
		.optional()
		.describe("Override generated SEO title when writing Emdash SEO fields"),
	seoDescription: z
		.string()
		.optional()
		.describe(
			"Override generated SEO description when writing Emdash SEO fields",
		),
	canonical: z
		.string()
		.optional()
		.describe("Canonical URL to store in Emdash SEO fields"),
});

export type GenerateBlogPostArgs = z.infer<typeof GenerateBlogPostInput>;
