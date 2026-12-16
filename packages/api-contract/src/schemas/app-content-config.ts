/**
 * App content configuration schemas: branding, content tool UI and AI
 * settings, and blog configuration.
 */

import * as z from "zod";

/**
 * App branding schema
 * Extended to capture all Firecrawl branding extraction fields
 */
export const AppBrandingSchema = z.object({
	logo: z.string().nullish(),
	/** Detected color scheme from page ("light" or "dark") */
	colorScheme: z.enum(["light", "dark"]).nullish(),
	colors: z
		.object({
			// Core brand colors
			primary: z.string().nullish(),
			secondary: z.string().nullish(),
			accent: z.string().nullish(),
			/** Optional light brand tint for subtle backgrounds and badges. */
			tint: z.string().nullish(),
			primaryTint: z.string().nullish(),
			/** Optional pressed/hover color for primary interactive elements. */
			primaryHover: z.string().nullish(),
			primaryDark: z.string().nullish(),
			interactiveHover: z.string().nullish(),
			// UI colors
			background: z.string().nullish(),
			text: z.string().nullish(),
			textSecondary: z.string().nullish(),
			link: z.string().nullish(),
			// Semantic colors
			success: z.string().nullish(),
			warning: z.string().nullish(),
			error: z.string().nullish(),
		})
		.nullish(),
	colorsDark: z
		.object({
			// Core brand colors
			primary: z.string().nullish(),
			secondary: z.string().nullish(),
			accent: z.string().nullish(),
			/** Optional light brand tint for subtle backgrounds and badges. */
			tint: z.string().nullish(),
			primaryTint: z.string().nullish(),
			/** Optional pressed/hover color for primary interactive elements. */
			primaryHover: z.string().nullish(),
			primaryDark: z.string().nullish(),
			interactiveHover: z.string().nullish(),
			// UI colors
			background: z.string().nullish(),
			text: z.string().nullish(),
			textSecondary: z.string().nullish(),
			link: z.string().nullish(),
			// Semantic colors
			success: z.string().nullish(),
			warning: z.string().nullish(),
			error: z.string().nullish(),
		})
		.nullish(),
	fonts: z
		.object({
			heading: z.string().nullish(),
			body: z.string().nullish(),
			provider: z.string().nullish(),
		})
		.nullish(),
	/** Main brand/product homepage used by CMS chrome links. */
	homepageUrl: z.string().nullish(),
	/** Tenant theme mode. `system` enables light/dark switching; fixed modes hide the switcher. */
	themeMode: z.enum(["light", "dark", "system"]).nullish(),
	images: z
		.object({
			logo: z.string().nullish(),
			favicon: z.string().nullish(),
			ogImage: z.string().nullish(),
		})
		.nullish(),
});
export type AppBranding = z.infer<typeof AppBrandingSchema>;

/**
 * Content tool UI customization config
 * Allows apps to customize the search_content tool title/description
 */
export const ContentToolUIConfigSchema = z.object({
	title: z.string().optional(),
	description: z.string().optional(),
});
export type ContentToolUIConfig = z.infer<typeof ContentToolUIConfigSchema>;

/**
 * Content AI config
 * Allows apps to customize AI answer generation for content search
 */
export const ContentAIConfigSchema = z.object({
	aiModel: z.string().optional(),
	temperature: z.number().optional(),
	maxTokens: z.number().optional(),
	systemPrompt: z.string().optional(),
	syncInterval: z.enum(["daily", "weekly", "monthly", "disabled"]).optional(),
});
export type ContentAIConfig = z.infer<typeof ContentAIConfigSchema>;

/**
 * Blog image generation config
 */
export const BlogImageStyleSchema = z.enum([
	"photorealistic",
	"illustration",
	"diagram",
	"abstract",
]);
export type BlogImageStyle = z.infer<typeof BlogImageStyleSchema>;

export const BlogImageGenerationSchema = z.object({
	enabled: z.boolean().optional(),
	style: BlogImageStyleSchema.optional(),
	prompt: z.string().optional(),
	negativePrompt: z.string().optional(),
	size: z.enum(["1792x1024", "1024x1024", "1024x1792"]).optional(),
	model: z.string().optional(),
});
export type BlogImageGeneration = z.infer<typeof BlogImageGenerationSchema>;

/**
 * Blog config (metadata.blogConfig)
 */
export const VoicePersonaSchema = z.object({
	icpProfile: z.string().optional(),
	voiceStyle: z.string().optional(),
	doList: z.array(z.string()).optional(),
	dontList: z.array(z.string()).optional(),
	examplePhrases: z.array(z.string()).optional(),
});
export type VoicePersona = z.infer<typeof VoicePersonaSchema>;

export const BlogCompanyDataSchema = z.object({
	companyName: z.string().optional(),
	companyUrl: z.string().optional(),
	industry: z.string().optional(),
	description: z.string().optional(),
	products: z.string().optional(),
	targetAudience: z.string().optional(),
	tone: z.string().optional(),
	painPoints: z.string().optional(),
	valuePropositions: z.string().optional(),
});
export type BlogCompanyData = z.infer<typeof BlogCompanyDataSchema>;

export const ContentStrategySchema = z.object({
	targetAeoScore: z.number().optional(),
	autoPublish: z.boolean().optional(),
	maxPostsPerWeek: z.number().optional(),
	focusKeywords: z.array(z.string()).optional(),
});
export type ContentStrategy = z.infer<typeof ContentStrategySchema>;

export const BlogConfigSchema = z.object({
	enabled: z.boolean().optional(),
	blogTitle: z.string().optional(),
	blogDescription: z.string().optional(),
	defaultTone: z.enum(["professional", "casual", "technical"]).optional(),
	sitemapEnabled: z.boolean().optional(),
	rssEnabled: z.boolean().optional(),
	privacyBannerEnabled: z.boolean().optional(),
	/** Author URL for schema markup and generated content attribution. */
	authorUrl: z.string().optional(),
	imageGeneration: BlogImageGenerationSchema.optional(),
	voicePersona: VoicePersonaSchema.optional(),
	companyData: BlogCompanyDataSchema.optional(),
	competitors: z.array(z.string()).optional(),
	contentStrategy: ContentStrategySchema.optional(),
	// Per-org i18n. The Astro bundle declares the platform-wide superset
	// (en/de/es/fr/it/pt/nl); this list narrows enabled locales for the org
	// and `defaultLocale` drives root-locale redirect behavior in the
	// tenant middleware.
	locales: z.array(z.string()).optional(),
	defaultLocale: z.string().optional(),
	/** Custom public hostname for the CMS (e.g. "blog.acme.example"). Used by cms-runtime to resolve custom domains. */
	cmsDomain: z.string().optional(),
	/**
	 * Descope tenant ID used for Emdash admin login.
	 * Defaults to the owning organization tenant when omitted.
	 */
	authDescopeTenantId: z.string().optional(),
	/**
	 * Public mount path for reverse-proxied CMS content (e.g. "/ratgeber").
	 * Keep publicSiteUrl origin-only; content paths belong to Emdash urlPattern.
	 */
	publicPathPrefix: z.string().optional(),
	/**
	 * Studio starter the tenant deploys from (maps to apps/cms/templates/{slug}).
	 * Authoritative source the deploy workflow reads to select the template;
	 * defaults to "tedix". Set "marketing" for full-site / landing-page tenants.
	 */
	templateSlug: z.string().optional(),
});
export type BlogConfig = z.infer<typeof BlogConfigSchema>;
