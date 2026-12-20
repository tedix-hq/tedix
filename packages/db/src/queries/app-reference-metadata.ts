import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import { readIdentityRoutingValue } from "../identity-routing-cache";
import { apps as schemaApps, type App } from "../schema/apps";
import { organizations as schemaOrganizations } from "../schema/organizations";

/** Look up a routing slug without organization scope. */
export async function getAppBySlug(
	db: DbClient,
	slug: string,
): Promise<App | null> {
	return readIdentityRoutingValue(db, ["app-slug", slug], async () => {
		return (
			(await db.query.apps.findFirst({
				where: { slug: slug.toLowerCase() },
			})) ?? null
		);
	});
}

/**
 * Get app by slug scoped to an organization.
 *
 * Slugs are unique per `(organizationId, slug)` — NOT globally (see the
 * `uniq_app_org_slug` constraint) — so the bare {@link getAppBySlug} can resolve
 * a *different* org's app for a shared slug. Use this on any path where the
 * result must belong to a specific tenant, e.g. kernel direct-read provider
 * resolution: a bare lookup could otherwise apply another org's tenant
 * tool-param defaults (workspace ids / credentials) to this org's tool call.
 */
export async function getAppBySlugForOrg(
	db: DbClient,
	slug: string,
	organizationId: string,
): Promise<App | null> {
	return readIdentityRoutingValue(
		db,
		["app-org-slug", organizationId, slug],
		async () => {
			return (
				(await db.query.apps.findFirst({
					where: { slug: slug.toLowerCase(), organizationId },
				})) ?? null
			);
		},
	);
}

export type AppReferenceMetadataRow = Pick<
	App,
	"id" | "slug" | "name" | "organizationId" | "metadata"
>;

/** Narrow organization-scoped seed projection for app-reference traversal. */
export async function listAppReferenceMetadataByOrganization(
	db: DbClient,
	organizationId: string,
): Promise<AppReferenceMetadataRow[]> {
	const apps = coreTable(db, schemaApps);
	return db
		.select({
			id: apps.id,
			slug: apps.slug,
			name: apps.name,
			organizationId: apps.organizationId,
			metadata: apps.metadata,
		})
		.from(apps)
		.where(eq(apps.organizationId, organizationId));
}

/** Narrow bulk projection for recursive app-reference traversal. */
export async function listAppReferenceMetadataBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<AppReferenceMetadataRow[]> {
	const apps = coreTable(db, schemaApps);
	const rows: AppReferenceMetadataRow[] = [];
	const normalizedSlugs = [
		...new Set(slugs.map((slug) => slug.trim().toLowerCase()).filter(Boolean)),
	];
	if (normalizedSlugs.length) {
		rows.push(
			...(await db
				.select({
					id: apps.id,
					slug: apps.slug,
					name: apps.name,
					organizationId: apps.organizationId,
					metadata: apps.metadata,
				})
				.from(apps)
				.where(anyIds(db, apps.slug, normalizedSlugs))),
		);
	}
	return rows;
}

/**
 * Narrow bulk projection by app id, for `aggregateApps` entries that link by
 * their stable `appId` instead of a slug.
 */
export async function listAppReferenceMetadataByIds(
	db: DbClient,
	ids: string[],
): Promise<AppReferenceMetadataRow[]> {
	const apps = coreTable(db, schemaApps);
	const rows: AppReferenceMetadataRow[] = [];
	const uniqueIds = [...new Set(ids.filter(Boolean))];
	if (uniqueIds.length) {
		rows.push(
			...(await db
				.select({
					id: apps.id,
					slug: apps.slug,
					name: apps.name,
					organizationId: apps.organizationId,
					metadata: apps.metadata,
				})
				.from(apps)
				.where(anyIds(db, apps.id, uniqueIds))),
		);
	}
	return rows;
}

export type PreviewSourceAppRow = AppReferenceMetadataRow & {
	sourceOrgSlug: string;
	sourceOrgTenantId: string | null;
};

/** Resolve aggregate preview sources and their ownership in one set lookup. */
export async function listPreviewSourceAppsBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<PreviewSourceAppRow[]> {
	const apps = coreTable(db, schemaApps);
	const organizations = coreTable(db, schemaOrganizations);
	const rows: PreviewSourceAppRow[] = [];
	const normalizedSlugs = [
		...new Set(slugs.map((slug) => slug.trim().toLowerCase()).filter(Boolean)),
	];
	if (normalizedSlugs.length) {
		rows.push(
			...(await db
				.select({
					id: apps.id,
					slug: apps.slug,
					name: apps.name,
					organizationId: apps.organizationId,
					metadata: apps.metadata,
					sourceOrgSlug: sql<string>`${organizations.slug}`.as(
						"source_org_slug",
					),
					sourceOrgTenantId: sql<
						string | null
					>`${organizations.descopeTenantId}`.as("source_org_tenant_id"),
				})
				.from(apps)
				.innerJoin(organizations, eq(apps.organizationId, organizations.id))
				.where(anyIds(db, apps.slug, normalizedSlugs))),
		);
	}
	return rows;
}

/** {@link listPreviewSourceAppsBySlugs} for entries that link by `appId`. */
export async function listPreviewSourceAppsByIds(
	db: DbClient,
	ids: string[],
): Promise<PreviewSourceAppRow[]> {
	const apps = coreTable(db, schemaApps);
	const organizations = coreTable(db, schemaOrganizations);
	const rows: PreviewSourceAppRow[] = [];
	const uniqueIds = [...new Set(ids.filter(Boolean))];
	if (uniqueIds.length) {
		rows.push(
			...(await db
				.select({
					id: apps.id,
					slug: apps.slug,
					name: apps.name,
					organizationId: apps.organizationId,
					metadata: apps.metadata,
					sourceOrgSlug: sql<string>`${organizations.slug}`.as(
						"source_org_slug",
					),
					sourceOrgTenantId: sql<
						string | null
					>`${organizations.descopeTenantId}`.as("source_org_tenant_id"),
				})
				.from(apps)
				.innerJoin(organizations, eq(apps.organizationId, organizations.id))
				.where(anyIds(db, apps.id, uniqueIds))),
		);
	}
	return rows;
}
