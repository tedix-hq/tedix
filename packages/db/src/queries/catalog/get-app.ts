/**
 * App Catalog Queries — Get single app + slug/update/delete operations.
 * Split from catalog.ts (mechanical move; bodies unchanged).
 */

import { and, asc, eq, ne, notExists } from "drizzle-orm";
import { apps as schemaApps } from "../../schema/apps";
import {
	appCatalog as schemaAppCatalog,
	appCatalogStoreListings as schemaAppCatalogStoreListings,
	type CatalogApp,
	type CatalogStoreListing,
	type NewCatalogApp,
	type NewCatalogStoreListing,
} from "../../schema/catalog";
import { coreTable } from "../../core-store/client";
import { batchNonEmpty } from "../../utils/batch";
import { catalogNow } from "./clock";
import {
	isTemplatedMcpEndpoint,
	registrableVendorDomain,
} from "./endpoint-normalization";
import type { Database } from "./tool-source-policy";

// =============================================================================
// GET SINGLE APP
// =============================================================================

/**
 * Get a catalog app by internal ID
 */
export async function getCatalogAppById(
	db: Database,
	id: string,
): Promise<CatalogApp | null> {
	return (await db.query.appCatalog.findFirst({ where: { id } })) ?? null;
}

/**
 * Get a catalog app by slug
 * Used for SEO-friendly URLs (e.g., /marketplace/kleinanzeigen)
 *
 * `app_catalog.slug` has no physical UNIQUE yet (schema declares `app_catalog_slug_unique`,
 * but no migration emitted it — the applied DDL carries only the non-unique
 * `app_catalog_slug_idx`), so duplicate holders can exist until that index
 * lands. Resolve to the oldest claim (`createdAt`, then `id`) — the row that
 * first held the slug is the identity external copies (mcp subdomain,
 * connection provider ids, Code Mode namespaces, /marketplace links) were
 * minted against.
 */
export async function getCatalogAppBySlug(
	db: Database,
	slug: string,
): Promise<CatalogApp | null> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const result = await db
		.select()
		.from(appCatalog)
		.where(eq(appCatalog.slug, slug))
		.orderBy(asc(appCatalog.createdAt), asc(appCatalog.id))
		.limit(1);

	return result[0] ?? null;
}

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
		.replace(/^-|-$/g, "") // Remove leading/trailing hyphens
		.slice(0, 50); // Max 50 chars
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
	// All holders must be a different vendor; one same-vendor or unknown-domain
	// holder makes the rows siblings, not namesakes.
	const holders = await db
		.select({ website: appCatalog.website })
		.from(appCatalog)
		.where(eq(appCatalog.slug, baseSlug));
	for (const holder of holders) {
		const holderDomain = registrableVendorDomain(holder.website);
		if (!holderDomain || holderDomain === domain) return null;
	}
	if (holders.length === 0) return null;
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
	if (label && label !== baseSlug) return `${baseSlug}-${label}`.slice(0, 50);
	return sanitizeToSlug(domain.replaceAll(".", "-"));
}

/**
 * A disabled entry that no app was ever built from holds its slug only by
 * history. Move it aside so the vendor's live entry gets the plain name
 * instead of a numbered one (`resend-2`), which every base app, connection
 * provider, tenant install and Code Mode namespace would otherwise inherit.
 *
 * Returns true only when nothing but `excludeId` still holds `slug` after the
 * retired holders moved; a live holder or one with apps built from it keeps
 * the slug and returns false.
 */
export async function releaseRetiredCatalogSlug(
	db: Database,
	slug: string,
	excludeId?: string,
): Promise<boolean> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	// Releasing is all-or-nothing: while duplicates can exist, renaming only the
	// retired holders would report the slug free although a kept holder still
	// owns it and its external copies.
	const holders = await db
		.select({ id: appCatalog.id, status: appCatalog.status })
		.from(appCatalog)
		.where(
			and(
				eq(appCatalog.slug, slug),
				excludeId ? ne(appCatalog.id, excludeId) : undefined,
			),
		);
	if (holders.length === 0) return true;
	const apps = coreTable(db, schemaApps);
	const releases: string[] = [];
	for (const holder of holders) {
		if (holder.status !== "DISABLED") return false;
		const [builtFrom] = await db
			.select({ id: apps.id })
			.from(apps)
			.where(eq(apps.catalogAppId, holder.id))
			.limit(1);
		if (builtFrom) return false;
		releases.push(holder.id);
	}
	await db.batch(
		batchNonEmpty(
			releases.map((id) =>
				db
					.update(appCatalog)
					.set({
						slug: `${slug}-retired-${id.slice(0, 8)}`,
						updatedAt: catalogNow(db),
					})
					.where(eq(appCatalog.id, id)),
			),
		),
	);
	return true;
}

/**
 * Claim `slug` for row `id` in one conditional statement. The schema declares
 * `app_catalog_slug_unique` but no migration ever emitted it, so a plain
 * check-then-write can mint the same slug twice; `NOT EXISTS` inside the
 * UPDATE serializes the claim with any competing write. Returns true when `id`
 * now holds `slug`.
 */
export async function claimCatalogAppSlug(
	db: Database,
	id: string,
	slug: string,
): Promise<boolean> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const claimed = await db
		.update(appCatalog)
		.set({ slug, updatedAt: catalogNow(db) })
		.where(
			and(
				eq(appCatalog.id, id),
				notExists(
					db
						.select({ id: appCatalog.id })
						.from(appCatalog)
						.where(and(eq(appCatalog.slug, slug), ne(appCatalog.id, id))),
				),
			),
		)
		.returning({ id: appCatalog.id });
	return claimed.length === 1;
}

/**
 * Assign a slug to an existing row — a fresh insert still carrying no slug, or
 * a legacy row being backfilled — by claiming candidates in preference order:
 * the plain slug (after moving retired holders aside), the domain-qualified
 * form for a different vendor, then `<base>-<n>`. Each claim is atomic, so a
 * contested candidate is conceded rather than duplicated.
 */
export async function assignUniqueCatalogAppSlug(
	db: Database,
	id: string,
	name: string,
	options?: {
		storeSourceId?: string | null;
		baseUrl?: string | null;
		website?: string | null;
	},
): Promise<string> {
	const baseSlug = generateSlug(name, {
		storeSourceId: options?.storeSourceId,
		baseUrl: options?.baseUrl,
	});
	if (
		(await releaseRetiredCatalogSlug(db, baseSlug, id)) &&
		(await claimCatalogAppSlug(db, id, baseSlug))
	)
		return baseSlug;
	const qualified = await domainQualifiedCatalogSlug(
		db,
		baseSlug,
		options?.website,
	);
	if (qualified && (await claimCatalogAppSlug(db, id, qualified)))
		return qualified;
	for (let counter = 2; counter <= 100; counter++) {
		const candidate = `${baseSlug}-${counter}`;
		if (await claimCatalogAppSlug(db, id, candidate)) return candidate;
	}
	const fallback = `${baseSlug}-${crypto.randomUUID().slice(0, 8)}`;
	if (await claimCatalogAppSlug(db, id, fallback)) return fallback;
	throw new Error(
		`Could not claim a slug for "${name}" (${id}): every candidate is held.`,
	);
}

export async function updateCatalogAppScanAuth(
	db: Database,
	id: string,
	encryptedHeaders: string | null,
): Promise<void> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	await db
		.update(appCatalog)
		.set({
			scanAuthHeaders: encryptedHeaders,
			updatedAt: catalogNow(db),
		})
		.where(eq(appCatalog.id, id));
}

export async function updateCatalogAppScanConnection(
	db: Database,
	id: string,
	connection: {
		connectionId: string;
		connectionHeader: string;
		connectionTemplate: string;
		organizationId: string;
	},
): Promise<void> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	await db
		.update(appCatalog)
		.set({
			scanConnectionId: connection.connectionId,
			scanConnectionHeader: connection.connectionHeader,
			scanConnectionTemplate: connection.connectionTemplate,
			scanOrganizationId: connection.organizationId,
			updatedAt: catalogNow(db),
		})
		.where(eq(appCatalog.id, id));
}

/**
 * Fields a removal request clears. The tombstone keeps only what a store
 * refresh matches on (endpoint hash, store source id), so it is recognised
 * and skipped instead of recreated.
 */
const SUPPRESSED_APP_SCRUB = {
	isDiscoverable: false,
	developer: null,
	website: null,
	privacyPolicy: null,
	termsOfService: null,
	documentationUrl: null,
	supportUrl: null,
	screenshots: null,
	seoDescription: null,
	richContent: null,
	rawData: null,
} satisfies Partial<NewCatalogApp>;

export async function updateCatalogApp(
	db: Database,
	id: string,
	data: Partial<NewCatalogApp>,
): Promise<CatalogApp | null> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const appCatalogStoreListings = coreTable(db, schemaAppCatalogStoreListings);
	const existing = await getCatalogAppById(db, id);
	if (!existing) return null;

	const appUpdate = db
		.update(appCatalog)
		.set({
			...data,
			...(data.status === "SUPPRESSED" ? SUPPRESSED_APP_SCRUB : {}),
			updatedAt: catalogNow(db),
		})
		.where(eq(appCatalog.id, id));
	if (data.status === "SUPPRESSED") {
		await db.batch([
			appUpdate,
			db
				.update(appCatalogStoreListings)
				.set({ storeDescription: null, rawData: null })
				.where(eq(appCatalogStoreListings.catalogAppId, id)),
		]);
	} else {
		await appUpdate;
	}

	return getCatalogAppById(db, id);
}

export async function updateCatalogStoreListing(
	db: Database,
	id: string,
	data: Partial<NewCatalogStoreListing>,
): Promise<CatalogStoreListing | null> {
	const appCatalogStoreListings = coreTable(db, schemaAppCatalogStoreListings);
	const existing = await db
		.select()
		.from(appCatalogStoreListings)
		.where(eq(appCatalogStoreListings.id, id))
		.limit(1);
	if (!existing[0]) return null;

	await db
		.update(appCatalogStoreListings)
		.set({
			...data,
			lastSyncedAt: data.lastSyncedAt ?? new Date().toISOString(),
		})
		.where(eq(appCatalogStoreListings.id, id));

	const updated = await db
		.select()
		.from(appCatalogStoreListings)
		.where(eq(appCatalogStoreListings.id, id))
		.limit(1);
	return updated[0] ?? null;
}

export async function deleteCatalogApp(
	db: Database,
	id: string,
): Promise<{ deleted: boolean; name: string | null }> {
	const appCatalog = coreTable(db, schemaAppCatalog);
	const existing = await getCatalogAppById(db, id);
	if (!existing) return { deleted: false, name: null };

	await db.delete(appCatalog).where(eq(appCatalog.id, id));
	return { deleted: true, name: existing.name };
}
