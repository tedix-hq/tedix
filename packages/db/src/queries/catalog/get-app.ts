import { and, eq, ne, notExists, sql } from "drizzle-orm";
import { pgTextArray } from "../../core-store/pg-sql";
import type { CatalogApp, NewCatalogApp } from "../../schema/catalog";
import { appCatalog, apps } from "../../schema-pg/tables/access";
import { appCatalogStoreListings } from "../../schema-pg/tables/app-catalog";
import { catalogNow } from "./clock";
import {
	domainQualifiedCatalogSlug,
	generateSlug,
	releaseRetiredCatalogSlug,
} from "./slugs";
import type { DbClient as Database } from "../../client";

export { generateSlug };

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
	const [row] = await db
		.select()
		.from(appCatalog)
		.where(eq(appCatalog.id, id))
		.limit(1);
	return row ?? null;
}

/** Resolve one page of authorized installations without fetching full catalog entries. */
export async function getCatalogSlugs(db: Database, ids: string[]) {
	if (!ids.length) return new Map<string, string>();
	const rows = await db
		.select({ id: appCatalog.id, slug: appCatalog.slug })
		.from(appCatalog)
		.where(sql`${appCatalog.id} = ANY(${pgTextArray(ids)}::text[])`);
	const slugs = new Map<string, string>();
	for (const row of rows) if (row.slug) slugs.set(row.id, row.slug);
	return slugs;
}

export async function catalogSignInById(db: Database, ids: string[]) {
	if (!ids.length)
		return new Map<
			string,
			Pick<CatalogApp, "mcpEndpointNormalized" | "authTypes">
		>();
	const rows = await db
		.select({
			id: appCatalog.id,
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			authTypes: appCatalog.authTypes,
		})
		.from(appCatalog)
		.where(sql`${appCatalog.id} = ANY(${pgTextArray(ids)}::text[])`);
	return new Map(rows.map((row) => [row.id, row]));
}
export async function getCatalogMcpSignIn(db: Database, id: string) {
	const [row] = await db
		.select({
			mcpEndpointNormalized: appCatalog.mcpEndpointNormalized,
			authTypes: appCatalog.authTypes,
		})
		.from(appCatalog)
		.where(eq(appCatalog.id, id))
		.limit(1);
	return row ?? null;
}

/**
 * Get a catalog app by slug
 * Used for SEO-friendly URLs (e.g., /marketplace/kleinanzeigen)
 */
export async function getCatalogAppBySlug(
	db: Database,
	slug: string,
): Promise<CatalogApp | null> {
	const result = await db
		.select()
		.from(appCatalog)
		.where(eq(appCatalog.slug, slug))
		.limit(1);

	return result[0] ?? null;
}

/**
 * Claim a slug if no other row holds it. Concurrent writers can share a
 * snapshot, so the unique constraint arbitrates and a losing claim can try the
 * next candidate.
 */
export async function claimCatalogAppSlug(
	db: Database,
	id: string,
	slug: string,
): Promise<boolean> {
	try {
		const claimed = await db
			.update(appCatalog)
			.set({ slug, updatedAt: catalogNow() })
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
	} catch (error) {
		for (
			let cause: unknown = error;
			cause instanceof Error;
			cause = cause.cause
		) {
			const pgError = cause as Error & {
				code?: string;
				constraint_name?: string;
				constraint?: string;
			};
			if (
				pgError.code === "23505" &&
				(pgError.constraint_name ?? pgError.constraint) ===
					"app_catalog_slug_key"
			)
				return false;
		}
		throw error;
	}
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
	await db
		.update(appCatalog)
		.set({
			scanAuthHeaders: encryptedHeaders,
			updatedAt: catalogNow(),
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
	await db
		.update(appCatalog)
		.set({
			scanConnectionId: connection.connectionId,
			scanConnectionHeader: connection.connectionHeader,
			scanConnectionTemplate: connection.connectionTemplate,
			scanOrganizationId: connection.organizationId,
			updatedAt: catalogNow(),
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
	const existing = await getCatalogAppById(db, id);
	if (!existing) return null;

	const appUpdate = db
		.update(appCatalog)
		.set({
			...data,
			...(data.status === "SUPPRESSED" ? SUPPRESSED_APP_SCRUB : {}),
			updatedAt: catalogNow(),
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

export async function deleteCatalogApp(
	db: Database,
	id: string,
): Promise<{ deleted: boolean; name: string | null }> {
	const existing = await getCatalogAppById(db, id);
	if (!existing) return { deleted: false, name: null };

	await db.delete(appCatalog).where(eq(appCatalog.id, id));
	return { deleted: true, name: existing.name };
}

/** Roll back a new catalog row unless another app already uses it. */
export async function deleteUnusedCatalogApp(db: Database, id: string) {
	await db
		.delete(appCatalog)
		.where(
			and(
				eq(appCatalog.id, id),
				notExists(
					db
						.select({ id: apps.id })
						.from(apps)
						.where(eq(apps.catalogAppId, id)),
				),
			),
		);
}
