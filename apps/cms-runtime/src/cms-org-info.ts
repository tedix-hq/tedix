import { getCmsSiteBySlug } from "@tedix/db/queries/cms-sites/records";
import {
	buildSurfaceUrl,
	platformDomainForEnvironment,
} from "@tedix/tenant-directory";
import { cmsDb } from "./core-store";
import type { Env } from "./env";
import {
	normalizeWebMcpToolPacks,
	type WebMcpToolPack,
} from "./webmcp-tool-packs";

export interface OrgInfo {
	slug: string;
	siteId: string;
	templateSlug: string;
	r2BucketName: string;
	siteTitle: string;
	/**
	 * Per-org branding (logo, palette, fonts, social URLs) auto-extracted at
	 * app creation and editable in the dashboard. Serialized JSON injected
	 * into the tenant isolate; the SEO plugin + theme read it for sameAs,
	 * twitter handle, logo URL, etc. — without per-org content backfill.
	 */
	brandingJson: string | null;
	socialJson: string | null;
	/**
	 * Descope tenant used for CMS admin authentication.
	 *
	 * Defaults to the app owner's tenant, but can be overridden through
	 * metadata.blogConfig.authDescopeTenantId for customer-owned editorial access.
	 */
	descopeTenantId: string;
	/** Explicit platform-D1 marker for the immutable assertion-aware bundle. */
	humanAssertionBundleEtag: string | null;
	/** Custom public hostname (e.g. "blog.example.com") used for routing lookup. */
	cmsDomain: string | null;
	/**
	 * Public origin/base URL. Collection paths are owned by native Emdash
	 * urlPattern, so reverse-proxy prefixes such as /ratgeber should be modeled
	 * on the collection, not encoded into this base URL.
	 * Falls back to the cms.tedix.dev URL when unset.
	 */
	publicSiteUrl: string;
	/**
	 * Optional public mount path used by customer reverse proxies. This is not
	 * part of Emdash siteUrl; it lets the edge adapt infrastructure URLs and
	 * prefix-stripping proxy requests while collection urlPattern remains the
	 * canonical content-routing source.
	 */
	publicPathPrefix: string | null;
	/** Read-only public WebMCP packs enabled for this tenant. */
	webMcpToolPacks: readonly WebMcpToolPack[];
	/** Per-org default locale; tenant middleware redirects root-locale paths
	 * to `/{locale}/...` when this is set to a non-default locale. */
	defaultLocale: string | null;
	sitemapTrailingSlash?: boolean;
}

const orgCache = new Map<string, { info: OrgInfo | null; expiresAt: number }>();
const ORG_TTL_MS = 5 * 60 * 1000;

function normalizePublicPathPrefix(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed === "/") return null;
	const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
	const normalized = withLeadingSlash
		.replace(/\/{2,}/g, "/")
		.replace(/\/+$/, "");
	if (normalized === "/" || normalized.includes("..")) return null;
	return normalized;
}

export async function lookupOrg(
	env: Env,
	slug: string,
	fresh = false,
): Promise<OrgInfo | null> {
	const now = Date.now();
	const cached = orgCache.get(slug);
	if (!fresh && cached && cached.expiresAt > now) return cached.info;

	const db = cmsDb(env);
	const site = await getCmsSiteBySlug(db, slug);

	if (!site || site.status !== "active") {
		orgCache.set(slug, { info: null, expiresAt: now + ORG_TTL_MS });
		return null;
	}

	const ownerOrg = await db.query.organizations.findFirst({
		where: { id: site.organizationId },
	});
	const config = site.config ?? {};
	const blogConfig = (config.blog ?? {}) as Record<string, unknown>;
	const authDescopeTenantId =
		typeof blogConfig.authDescopeTenantId === "string"
			? blogConfig.authDescopeTenantId
			: null;
	const descopeTenantId = authDescopeTenantId ?? ownerOrg?.descopeTenantId;

	if (!descopeTenantId) {
		console.error(
			`[cms-runtime] CMS site ${slug} has no Descope auth tenant; set site config or organization.descopeTenantId`,
		);
		orgCache.set(slug, { info: null, expiresAt: now + ORG_TTL_MS });
		return null;
	}

	const r2BucketName = `tedix-cms-media-${slug}`;

	const branding = config.branding ?? null;
	const socialLinks = config.socialLinks ?? null;
	const cmsFallbackUrl =
		buildSurfaceUrl("cms", slug, {
			platformDomain: platformDomainForEnvironment(env.ENVIRONMENT),
		}) ?? `https://${slug}.cms.tedix.dev`;
	const cmsDomain = site.customDomain;
	const publicSiteUrl =
		site.canonicalUrl.replace(/\/+$/, "") ??
		(cmsDomain ? `https://${cmsDomain}` : null) ??
		cmsFallbackUrl;
	const publicPathPrefix = normalizePublicPathPrefix(site.publicPathPrefix);
	const webMcpConfig = (
		blogConfig as
			| {
					webMcp?: { enabled?: unknown; toolPacks?: unknown };
			  }
			| undefined
	)?.webMcp;
	const webMcpToolPacks =
		webMcpConfig?.enabled === false
			? []
			: normalizeWebMcpToolPacks(webMcpConfig?.toolPacks);
	const info: OrgInfo = {
		slug,
		siteId: site.id,
		templateSlug: site.templateSlug,
		r2BucketName,
		siteTitle: site.name,
		brandingJson: branding ? JSON.stringify(branding) : null,
		socialJson: socialLinks ? JSON.stringify(socialLinks) : null,
		descopeTenantId,
		humanAssertionBundleEtag:
			typeof blogConfig.humanAssertionBundleEtag === "string"
				? blogConfig.humanAssertionBundleEtag
				: null,
		cmsDomain: cmsDomain ?? null,
		publicSiteUrl,
		publicPathPrefix,
		webMcpToolPacks,
		sitemapTrailingSlash:
			typeof blogConfig.sitemapTrailingSlash === "boolean"
				? blogConfig.sitemapTrailingSlash
				: undefined,
		defaultLocale:
			typeof blogConfig.defaultLocale === "string"
				? blogConfig.defaultLocale
				: null,
	};
	orgCache.set(slug, { info, expiresAt: now + ORG_TTL_MS });
	return info;
}
