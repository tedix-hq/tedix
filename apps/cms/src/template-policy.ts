import {
	CMS_TEMPLATE_SLUGS,
	type CmsTemplateSlug,
} from "@tedix/api-contract/schemas/cms-template";
export { CMS_TEMPLATE_SLUGS, type CmsTemplateSlug };
export const DEFAULT_CMS_TEMPLATE_SLUG: CmsTemplateSlug = "tedix";

/**
 * Shared infrastructure in every canonical CMS starter. These paths are
 * deployment-critical (worker entry, auth, discovery routes, plugin glue) and
 * must stay synchronized across tenant sandboxes.
 */
export const LOCKED_FILES = [
	"src/middleware.ts",
	"src/middleware/site-builder-auth-bridge.ts",
	"src/worker.ts",
	"src/live.config.ts",
	"src/env.d.ts",
	"src/auth/descope.ts",
	"src/auth/descope-jwt-boundary.ts",
	"src/pages/rss.xml.ts",
	// Discovery routes that are still Tedix-specific. Emdash 0.11 owns
	// sitemap.xml, per-collection sitemaps, and robots.txt natively via
	// hasSeo, urlPattern, per-entry noIndex, and site:seo.robotsTxt.
	"src/pages/llms.txt.ts",
	"src/pages/_tedix/search.json.ts",
	"src/pages/posts/[slug].md.ts",
	"src/pages/[...path].md.ts",
	"src/pages/api/ai-search.ts",
	"src/pages/_emdash/api/tedix/complete-existing-setup.ts",
	"astro.config.mjs",
	"package.json",
	// Keep the resolved dependency set paired with package.json. Persistent
	// sandboxes otherwise retain a stale lockfile and can request removed patches.
	"bun.lock",
	"tsconfig.json",
	"wrangler.jsonc",
	// Emdash plugins — locked infrastructure, not user-vibe-coded.
	// Must be present in the sandbox before `astro build` runs.
	"src/plugins/tedix-seo-aeo/index.ts",
	"src/plugins/tedix-seo-aeo/metadata.ts",
	"src/plugins/tedix-page-search/index.ts",
	"src/plugins/tedix-homepage-policy/index.ts",
	"src/plugins/tedix-editor-actions/index.ts",
	"src/plugins/tedix-editor-actions/metadata.ts",
	"src/plugins/emdash-newsletter/index.ts",
	"src/plugins/tedix-tedi-bridge/index.ts",
	"src/plugins/tedix-site-builder/index.ts",
	"src/plugins/tedix-site-builder/admin.tsx",
	"src/plugins/tedix-site-builder/i18n.ts",
	// Public site URL helper — drives canonical/og:url/llms.txt emission
	// against the customer's reverse-proxy host. Imported by the locked
	// discovery routes; locking it keeps the helper signature stable.
	"src/lib/portable-content.ts",
	"src/lib/tedix-home-validation.ts",
	"src/lib/tedix-home-fields.json",
	"src/lib/tedix-home-copy-keys.json",
	"src/lib/platform-rpc.ts",
	"src/lib/publish-delivery.ts",
	"src/lib/site-url.ts",
	"src/lib/content-url.ts",
	"src/lib/blog-pagination.ts",
	"src/lib/theme-preference.ts",
	"src/lib/authored-discovery.ts",
	"src/lib/platform-branding.ts",
	"src/lib/post-markdown.ts",
	"src/lib/worker-loader-durable-objects.mjs",
	"src/lib/worker-loader-do-sql-runtime.ts",
	"src/lib/tenant-plugin-runner.ts",
	"src/lib/phosphor-per-icon-imports.ts",
] as const;

/** Branding transport remains platform infrastructure; presentation belongs to the site. */
const NATIVE_THEME_LOCKED_FILES = [
	"src/components/ThemeInit.astro",
	"src/components/ThemeControls.astro",
] as const;
const DEFAULT_EMDASH_PATCHES = [
	"patches/@emdash-cms/cloudflare@1.6.0.patch",
	"patches/@emdash-cms/plugin-forms@0.2.14.patch",
	"patches/emdash@1.6.0.patch",
] as const;
// tedix.dev's presentation already runs on EmDash 1.7.0; the marketing starter
// matches it so moving that site onto the starter does not downgrade it.
const MARKETING_EMDASH_PATCHES = [
	"patches/@emdash-cms/cloudflare@1.7.0.patch",
	"patches/@emdash-cms/plugin-forms@0.2.15.patch",
	"patches/emdash@1.7.0.patch",
] as const;
export const TEDIX_LOCKED_FILES = [...NATIVE_THEME_LOCKED_FILES] as const;

/**
 * Files only the retired Tedix-built marketing starter shipped. "marketing" now
 * names the EmDash marketing-cloudflare scaffold, so a "marketing" site whose
 * theme still has one of these was built from the retired starter. Syncing the
 * new starter into it would write files that do not match the site.
 */
const RETIRED_MARKETING_STARTER_FILES = [
	"src/layouts/BaseMarketing.astro",
	"src/components/blocks/Prose.astro",
	"src/components/blocks/CTABand.astro",
	"src/components/blocks/LogoStrip.astro",
	"src/components/blocks/TextWithImage.astro",
	"src/components/blocks/FounderProfile.astro",
	"src/components/blocks/ResearchSection.astro",
	"src/components/blocks/LinkDirectory.astro",
] as const;

/** Refuse to sync a starter into a site whose files came from a different starter. */
export async function assertSiteMatchesStarter(
	templateSlug: string | null | undefined,
	hasFile: (path: string) => Promise<boolean>,
): Promise<void> {
	if (normalizeCmsTemplateSlug(templateSlug) !== "marketing") return;
	for (const path of RETIRED_MARKETING_STARTER_FILES) {
		if (await hasFile(path)) {
			throw new Error(
				`This site was built from the retired Tedix marketing starter (${path} is present). ` +
					'The "marketing" starter is now the EmDash marketing template, so syncing it would ' +
					"write files that do not match this site. Move the site to a matching starter first.",
			);
		}
	}
}

/** Explicit adoption of site-owned presentation; old partial source cannot be restored safely. */
export const THEME_SOURCE_MANIFEST_PATH = "src/theme-source.json";
export const THEME_SOURCE_VERSION = 2;

export const EDITABLE_FILES = [
	"src/theme-release.json",
	THEME_SOURCE_MANIFEST_PATH,
	"src/styles/theme.css",
	"src/components/PostCard.astro",
	"src/pages/index.astro",
	"src/pages/404.astro",
	"src/pages/category/[slug].astro",
	"src/pages/tag/[slug].astro",
] as const;

export const EDITABLE_DIRS = [
	"src/components/",
	"src/layouts/",
	"src/pages/",
	"src/styles/",
	"src/i18n/",
	"src/utils/",
	"src/icons/",
] as const;

export function normalizeCmsTemplateSlug(
	templateSlug: string | null | undefined,
): CmsTemplateSlug {
	const slug = templateSlug?.trim() || DEFAULT_CMS_TEMPLATE_SLUG;
	if (!(CMS_TEMPLATE_SLUGS as readonly string[]).includes(slug)) {
		throw new Error(`Unknown CMS template: ${slug}`);
	}
	return slug as CmsTemplateSlug;
}

export function lockedFilesForTemplate(
	templateSlug?: string | null,
): readonly string[] {
	const slug = normalizeCmsTemplateSlug(templateSlug);
	const patches =
		slug === "marketing" ? MARKETING_EMDASH_PATCHES : DEFAULT_EMDASH_PATCHES;
	const locked = [...LOCKED_FILES, ...patches];
	if (slug === "tedix") return [...locked, ...TEDIX_LOCKED_FILES];
	return [...locked, "cms.config.mjs"];
}

/** No starter locks a whole directory; unknown slugs still fail. */
export function lockedDirsForTemplate(
	templateSlug?: string | null,
): readonly string[] {
	normalizeCmsTemplateSlug(templateSlug);
	return [];
}
