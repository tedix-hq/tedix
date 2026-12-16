import * as z from "zod";
import { badgeVariantSchema, responsiveColumnsSchema } from "./catalog-schemas";

export const commerceComponents = {
	Carousel: {
		props: z.object({
			autoPlay: z.boolean().nullable().describe("Auto-advance slides"),
			interval: z.number().nullable().describe("Auto-play interval in ms"),
			showDots: z.boolean().nullable().describe("Show navigation dots"),
			showArrows: z.boolean().nullable().describe("Show navigation arrows"),
			loop: z.boolean().nullable().describe("Enable infinite looping"),
		}),
		// Slides are the default content, which json-render delivers as
		// `children`; the carousel has no separately-named region.
		slots: [],
		description:
			"Horizontal scrollable carousel. Children are individual slides (typically Cards).",
	},

	ProductCard: {
		props: z.object({
			title: z.string().describe("Product name"),
			image: z.string().nullable().describe("Product image URL"),
			price: z.string().nullable().describe("Formatted price (e.g., '$29.99')"),
			originalPrice: z
				.string()
				.nullable()
				.describe("Original price for strikethrough"),
			rating: z.number().nullable().describe("Rating value (0-5)"),
			ratingCount: z.number().nullable().describe("Number of ratings"),
			badge: z
				.string()
				.nullable()
				.describe("Product badge (e.g., 'Sale', 'New')"),
			badgeVariant: badgeVariantSchema,
			url: z.string().nullable().describe("Product URL"),
			ctaLabel: z.string().nullable().describe("Call-to-action button label"),
		}),
		description:
			"Ecommerce product card with image, price, rating, and CTA. Designed for carousel/grid layouts.",
	},

	StatGroup: {
		props: z.object({
			stats: z
				.array(
					z.object({
						label: z.string(),
						value: z.string(),
						change: z.string().nullable(),
						changeType: z.enum(["positive", "negative", "neutral"]).nullable(),
					}),
				)
				.describe("Array of stat items"),
			columns: responsiveColumnsSchema.nullable(),
		}),
		description:
			"Group of inline metric stats. Compact alternative to multiple MetricCards.",
	},

	ContentCard: {
		props: z.object({
			title: z.string().describe("Article/content title"),
			snippet: z.string().nullable().describe("Content snippet/excerpt"),
			thumbnail: z.string().nullable().describe("Thumbnail image URL"),
			category: z.string().nullable().describe("Content category"),
			author: z.string().nullable().describe("Author name"),
			date: z.string().nullable().describe("Publication date"),
			url: z.string().nullable().describe("Content URL"),
			score: z.number().nullable().describe("Relevance score (0-1)"),
		}),
		description:
			"Content/article card for content search results. Shows title, snippet, metadata, and relevance.",
	},
};
