import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	containsWords,
	nameMatchRank,
	pgTextArray,
} from "../core-store/pg-sql";
import { appCatalog, apps } from "../schema-pg/core";

import * as appReferences from "./app-reference-metadata";

type App = typeof apps.$inferSelect;

function syncEnabled(path: string[]) {
	return sql`${apps.metadata} #> ${pgTextArray(path)}::text[] IN ('true'::jsonb, '1'::jsonb)`;
}

export type AppSyncSource = "openapi" | "google-discovery";

export async function listApiSyncApps(
	db: DbClient,
	options: { source?: AppSyncSource; limit?: number; offset?: number } = {},
): Promise<Array<{ id: string; slug: string }>> {
	const openApiEnabled = syncEnabled(["mcpConfig", "openApiSync", "enabled"]);
	const googleEnabled = syncEnabled([
		"mcpConfig",
		"googleDiscoverySync",
		"enabled",
	]);
	const enabled =
		options.source === "openapi"
			? openApiEnabled
			: options.source === "google-discovery"
				? googleEnabled
				: or(openApiEnabled, googleEnabled);
	return db
		.select({ id: apps.id, slug: apps.slug })
		.from(apps)
		.where(enabled)
		.orderBy(apps.id)
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 50))
		.offset(Math.max(options.offset ?? 0, 0));
}

export async function getAppMetadataById(db: DbClient, id: string) {
	const [row] = await db
		.select({ metadata: apps.metadata })
		.from(apps)
		.where(eq(apps.id, id))
		.limit(1);
	return row?.metadata;
}

export async function getLinkedOpenApiCatalogSnapshot(
	db: DbClient,
	appId: string,
): Promise<{ catalogAppId: string | null; toolSource: string | null } | null> {
	const [row] = await db
		.select({
			catalogAppId: apps.catalogAppId,
			toolSource: appCatalog.toolSource,
		})
		.from(apps)
		.leftJoin(appCatalog, eq(apps.catalogAppId, appCatalog.id))
		.where(eq(apps.id, appId))
		.limit(1);
	return row ?? null;
}

export async function listBaseAppsForCatalogApp(
	db: DbClient,
	catalogAppId: string,
): Promise<
	Array<{
		id: string;
		organizationId: string;
		name: string;
		metadata: App["metadata"];
	}>
> {
	return db
		.select({
			id: apps.id,
			organizationId: apps.organizationId,
			name: apps.name,
			metadata: apps.metadata,
		})
		.from(apps)
		.where(and(eq(apps.catalogAppId, catalogAppId), isNull(apps.sourceAppId)));
}

export async function getCatalogBaseApp(
	db: DbClient,
	input: { catalogAppId: string; baseAppId?: string },
): Promise<App | null> {
	const [row] = await db
		.select()
		.from(apps)
		.where(
			input.baseAppId
				? eq(apps.id, input.baseAppId)
				: and(
						eq(apps.catalogAppId, input.catalogAppId),
						isNull(apps.sourceAppId),
					),
		)
		.orderBy(sql`${apps.createdAt} ASC NULLS FIRST`)
		.limit(1);
	return row ?? null;
}

export async function listBaseAppsForCatalogApps(
	db: DbClient,
	catalogAppIds: string[],
): Promise<App[]> {
	if (!catalogAppIds.length) return [];
	return db
		.select()
		.from(apps)
		.where(
			and(
				sql`${apps.catalogAppId} = ANY(${pgTextArray(catalogAppIds)}::text[])`,
				isNull(apps.sourceAppId),
			),
		);
}

export async function getCatalogProxyApp(
	db: DbClient,
	input: { organizationId: string; catalogAppId: string; sourceAppId: string },
): Promise<App | null> {
	const [row] = await db
		.select()
		.from(apps)
		.where(
			and(
				eq(apps.organizationId, input.organizationId),
				eq(apps.catalogAppId, input.catalogAppId),
				eq(apps.sourceAppId, input.sourceAppId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function countAutoSyncBaseApps(db: DbClient): Promise<number> {
	return db.$count(apps, syncEnabled(["mcpConfig", "autoSync"]));
}

// Keep existing imports from queries/apps working after the reference split.
export type AppReferenceMetadataRow = appReferences.AppReferenceMetadataRow;
export type PreviewSourceAppRow = appReferences.PreviewSourceAppRow;

export function getAppByUniqueSlug(
	db: DbClient,
	slug: string,
): Promise<App | null> {
	return appReferences.getAppByUniqueSlug(db, slug);
}

export function getAppBySlugForOrg(
	db: DbClient,
	slug: string,
	organizationId: string,
): Promise<App | null> {
	return appReferences.getAppBySlugForOrg(db, slug, organizationId);
}

export function listAppReferenceMetadataByOrganization(
	db: DbClient,
	organizationId: string,
): Promise<AppReferenceMetadataRow[]> {
	return appReferences.listAppReferenceMetadataByOrganization(
		db,
		organizationId,
	);
}

export function listAppReferenceMetadataBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<AppReferenceMetadataRow[]> {
	return appReferences.listAppReferenceMetadataBySlugs(db, slugs);
}

export function listAppReferenceMetadataByIds(
	db: DbClient,
	ids: string[],
): Promise<AppReferenceMetadataRow[]> {
	return appReferences.listAppReferenceMetadataByIds(db, ids);
}

export function listPreviewSourceAppsBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<PreviewSourceAppRow[]> {
	return appReferences.listPreviewSourceAppsBySlugs(db, slugs);
}

export function listPreviewSourceAppsByIds(
	db: DbClient,
	ids: string[],
): Promise<PreviewSourceAppRow[]> {
	return appReferences.listPreviewSourceAppsByIds(db, ids);
}

// ============================================================================
// Organization-Scoped Queries
// ============================================================================

/**
 * Get all apps for an organization. With `search`, only the apps whose name,
 * slug or description hold every typed word, name matches first.
 */
export async function getAppsByOrganization(
	db: DbClient,
	organizationId: string,
	search?: string,
): Promise<App[]> {
	const inOrganization = eq(apps.organizationId, organizationId);
	const typed = search?.trim();
	if (!typed) return db.select().from(apps).where(inOrganization);
	return db
		.select()
		.from(apps)
		.where(
			and(
				inOrganization,
				...containsWords(
					sql`lower(concat_ws(' ', ${apps.name}, ${apps.slug}, ${apps.description}))`,
					typed,
				),
			),
		)
		.orderBy(nameMatchRank(apps.name, typed), apps.name, apps.id);
}

// ============================================================================
// Inherited Logos
// ============================================================================

type AppLogoLineage = Pick<
	App,
	"id" | "logoUrl" | "sourceAppId" | "catalogAppId"
>;

function present(value: string | null | undefined): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/**
 * The logo an app inherits when it has none of its own: its base app's logo
 * (`source_app_id`), else the base app's catalog logo, else its own catalog
 * entry's logo. Only apps without their own logo that inherit one appear in
 * the result.
 */
export async function getInheritedAppLogos(
	db: DbClient,
	rows: readonly AppLogoLineage[],
): Promise<Map<string, string>> {
	const pending = rows.filter((row) => !present(row.logoUrl));
	const inherited = new Map<string, string>();
	if (pending.length === 0) return inherited;

	const sourceIds = [
		...new Set(pending.map((row) => row.sourceAppId).filter(present)),
	];
	const sources = new Map<
		string,
		{ logoUrl: string | null; catalogAppId: string | null }
	>();
	if (sourceIds.length) {
		const found = await db
			.select({
				id: apps.id,
				logoUrl: apps.logoUrl,
				catalogAppId: apps.catalogAppId,
			})
			.from(apps)
			.where(sql`${apps.id} = ANY(${pgTextArray(sourceIds)}::text[])`);
		for (const source of found) sources.set(source.id, source);
	}

	const catalogIds = [
		...new Set(
			pending
				.flatMap((row) => [
					row.catalogAppId,
					row.sourceAppId ? sources.get(row.sourceAppId)?.catalogAppId : null,
				])
				.filter(present),
		),
	];
	const catalogLogos = new Map<string, string>();
	if (catalogIds.length) {
		const found = await db
			.select({ id: appCatalog.id, logoUrl: appCatalog.logoUrl })
			.from(appCatalog)
			.where(sql`${appCatalog.id} = ANY(${pgTextArray(catalogIds)}::text[])`);
		for (const entry of found) {
			if (present(entry.logoUrl)) catalogLogos.set(entry.id, entry.logoUrl);
		}
	}

	for (const row of pending) {
		const source = row.sourceAppId ? sources.get(row.sourceAppId) : undefined;
		const logo =
			(present(source?.logoUrl) ? source.logoUrl : undefined) ??
			(source?.catalogAppId
				? catalogLogos.get(source.catalogAppId)
				: undefined) ??
			(row.catalogAppId ? catalogLogos.get(row.catalogAppId) : undefined);
		if (logo) inherited.set(row.id, logo);
	}
	return inherited;
}
