import * as z from "zod";

export const CMS_PROXY_SITE_SETTINGS_SCHEMAS = {
	settings_get: {
		input: z.object({}),
		output: z
			.object({
				title: z.string().nullable().optional(),
				tagline: z.string().nullable().optional(),
				logo: z.record(z.string(), z.unknown()).nullable().optional(),
				favicon: z.record(z.string(), z.unknown()).nullable().optional(),
				url: z.string().nullable().optional(),
				postsPerPage: z.number().int().nullable().optional(),
				dateFormat: z.string().nullable().optional(),
				timezone: z.string().nullable().optional(),
				social: z.record(z.string(), z.unknown()).nullable().optional(),
				seo: z.record(z.string(), z.unknown()).nullable().optional(),
				data: z.record(z.string(), z.unknown()).optional(),
			})
			.catchall(z.unknown()),
	},
	settings_update: {
		input: z.object({
			title: z.string().optional().describe("Site title"),
			tagline: z.string().optional(),
			logo: z
				.object({ mediaId: z.string(), alt: z.string().optional() })
				.describe(
					"Native Emdash logo media reference. Use media_upload or media_search first.",
				)
				.optional(),
			favicon: z
				.object({ mediaId: z.string(), alt: z.string().optional() })
				.describe(
					"Native Emdash favicon media reference. Use media_upload or media_search first.",
				)
				.optional(),
			url: z.string().optional().describe("Canonical site URL"),
			postsPerPage: z.number().int().min(1).max(100).optional(),
			dateFormat: z.string().optional(),
			timezone: z.string().optional(),
			social: z
				.object({
					twitter: z.string().optional(),
					github: z.string().optional(),
					facebook: z.string().optional(),
					instagram: z.string().optional(),
					linkedin: z.string().optional(),
					youtube: z.string().optional(),
				})
				.optional(),
			seo: z
				.object({
					titleSeparator: z.string().optional(),
					defaultOgImage: z
						.object({ mediaId: z.string(), alt: z.string().optional() })
						.describe(
							"Native Emdash site-wide fallback social image. EmDashHead emits it as og:image, twitter:image, and BlogPosting image when a page has no own image.",
						)
						.optional(),
					additionalSitemaps: z
						.array(z.string().regex(/^\/sitemap-[a-z0-9][a-z0-9_-]*\.xml$/))
						.max(20)
						.optional(),
					robotsTxt: z.string().optional(),
					googleVerification: z.string().optional(),
					bingVerification: z.string().optional(),
				})
				.optional(),
		}),
	},
	complete_existing_setup: {
		input: z.object({}).strict(),
	},
} as const;
