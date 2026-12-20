import { and, eq, ne } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { coreTable } from "../../core-store/client";
import { apps as schemaApps } from "../../schema/apps";
import { appCatalog as schemaAppCatalog } from "../../schema/catalog";
import { catalogNow } from "./clock";
import {
	isTemplatedMcpEndpoint,
	registrableVendorDomain,
} from "./endpoint-normalization";

/**
 * Sanitize a string into a URL-friendly slug.
 * Strips non-ASCII characters (Korean, Chinese, Japanese, etc.) and normalizes.
 */
function sanitizeToSlug(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9\s-]/g, "") // Remove non-ASCII and special characters
		.replace(/\s+/g, "-") // Replace spaces with hyphens
		.replace(/-+/g, "-") // Replace multiple hyphens with single
		.replace(/^-/, "")
		.slice(0, 50)
		.replace(/-$/, "");
}

/**
 * Check whether a slug is usable: at least 2 chars, not purely numeric/dashes.
 */
function isValidSlug(slug: string): boolean {
	if (slug.length < 2) return false;
	// Reject slugs that are only dashes and/or digits (e.g. "", "-2", "123")
	if (/^[-0-9]*$/.test(slug)) return false;
	return true;
}

/**
 * Extract a slug fallback from a source app ID by stripping common prefixes.
 * e.g. "asdk_app_elpoint" -> "elpoint", "connector_my-app" -> "my-app"
 */
function slugFromSourceAppId(sourceAppId: string): string {
	const stripped = sourceAppId
		.replace(/^asdk_app_/, "")
		.replace(/^connector_/, "");
	return sanitizeToSlug(stripped);
}

/**
 * Extract a slug fallback from a URL's hostname.
 * e.g. "https://mcp.notion.com/mcp" -> "notion"
 */
function slugFromBaseUrl(baseUrl: string): string {
	try {
		const hostname = new URL(baseUrl).hostname;
		// Remove common prefixes/suffixes: www., mcp., .com, .io, etc.
		const cleaned = hostname
			.replace(/^(www\.|mcp\.|api\.)/, "")
			.replace(/\.(com|io|dev|app|org|net|co)$/, "");
		return sanitizeToSlug(cleaned);
	} catch {
		return sanitizeToSlug(baseUrl);
	}
}

/**
 * Generate a URL-friendly slug from an app name, with fallbacks for non-Latin names.
 *
 * When the name produces an empty or invalid slug (e.g. Korean "엘포인트"),
 * falls back to storeSourceId (the store SDK app ID, e.g. "asdk_app_elpoint")
 * or baseUrl domain in that order.
 *
 * Note: `storeSourceId` is the raw store identifier from the scan pipeline; the
 * persisted per-store id lives on `app_catalog_store_listings.source_app_id`.
 */
export function generateSlug(
	name: string,
	fallbacks?: { storeSourceId?: string | null; baseUrl?: string | null },
): string {
	const fromName = sanitizeToSlug(name);
	if (isValidSlug(fromName)) return fromName;

	// Fallback 1: derive from store SDK source ID (e.g. "asdk_app_elpoint" → "elpoint")
	if (fallbacks?.storeSourceId) {
		const fromSourceId = slugFromSourceAppId(fallbacks.storeSourceId);
		if (isValidSlug(fromSourceId)) return fromSourceId;
	}

	// Fallback 2: derive from baseUrl domain (a `{url}` template names nothing)
	if (fallbacks?.baseUrl && !isTemplatedMcpEndpoint(fallbacks.baseUrl)) {
		const fromUrl = slugFromBaseUrl(fallbacks.baseUrl);
		if (isValidSlug(fromUrl)) return fromUrl;
	}

	// Last resort: generate a random slug
	return `app-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * The domain-qualified alternative to `baseSlug` for a row whose vendor website
 * is `website`, or null when ANY holder of `baseSlug` is the same vendor (or
 * a domain is unknown) — then the rows are siblings, not namesakes, and a
 * domain suffix would not distinguish them.
 */
export async function domainQualifiedCatalogSlug(
	db: Database,
	baseSlug: string,
	website: string | null | undefined,
): Promise<string | null> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const domain = registrableVendorDomain(website);
	if (!domain) return null;
	// A same-vendor or unknown-domain holder makes the rows siblings, not namesakes.
	const [holder] = await db
		.select({ website: appCatalog.website })
		.from(appCatalog)
		.where(eq(appCatalog.slug, baseSlug))
		.limit(1);
	if (!holder) return null;
	const holderDomain = registrableVendorDomain(holder.website);
	if (!holderDomain || holderDomain === domain) return null;
	return qualifySlugWithDomain(baseSlug, domain);
}

/**
 * `breeze` + `breezesec.com` → `breeze-breezesec`; when the domain label is the
 * name itself (`breeze` + `breeze.pm`) the whole domain carries the distinction
 * (`breeze-pm`, not the stuttering `breeze-breeze`).
 */
export function qualifySlugWithDomain(
	baseSlug: string,
	domain: string,
): string {
	const label = sanitizeToSlug(domain.split(".")[0] ?? "");
	if (label && label !== baseSlug)
		return `${baseSlug}-${label}`.slice(0, 50).replace(/-+$/, "");
	return sanitizeToSlug(domain.replaceAll(".", "-"));
}

/**
 * A disabled entry that no app was ever built from holds its slug only by
 * history. Move it aside so the vendor's live entry gets the plain name
 * instead of a numbered one (`resend-2`), which every base app, connection
 * provider, tenant install and Code Mode namespace would otherwise inherit.
 *
 * Returns true only when nothing but `excludeId` still holds `slug` after the
 * retired holder moved; a live holder or one with apps built from it keeps
 * the slug and returns false.
 */
export async function releaseRetiredCatalogSlug(
	db: Database,
	slug: string,
	excludeId?: string,
): Promise<boolean> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const [holder] = await db
		.select({ id: appCatalog.id, status: appCatalog.status })
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.slug, slug),
				excludeId ? ne(appCatalog.id, excludeId) : undefined,
			),
		)
		.limit(1);
	if (!holder) return true;
	if (holder.status !== "DISABLED") return false;
	const apps = coreTable(db, schemaApps);
	const [builtFrom] = await db
		.select({ id: apps.id })
		.from(apps)
		.where(eq(apps.catalogAppId, holder.id))
		.limit(1);
	if (builtFrom) return false;
	await db
		.update(appCatalog)
		.set({
			slug: `${slug}-retired-${holder.id.slice(0, 8)}`,
			updatedAt: catalogNow(db),
		})
		.where(eq(appCatalog.id, holder.id));
	return true;
}
