import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../client";
import { pgTextArray } from "../core-store/dialect";
import { readIdentityRoutingValue } from "../identity-routing-cache";
import { apps, organizations } from "../schema-pg/core";

type App = typeof apps.$inferSelect;

/** Look up a routing slug without organization scope. */
export async function getAppBySlug(
	db: DbClient,
	slug: string,
): Promise<App | null> {
	return readIdentityRoutingValue(db, ["app-slug", slug], async () => {
		const [row] = await db
			.select()
			.from(apps)
			.where(eq(apps.slug, slug.toLowerCase()))
			.limit(1);
		return row ?? null;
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
			const [row] = await db
				.select()
				.from(apps)
				.where(
					and(
						eq(apps.slug, slug.toLowerCase()),
						eq(apps.organizationId, organizationId),
					),
				)
				.limit(1);
			return row ?? null;
		},
	);
}

export type AppReferenceMetadataRow = Pick<
	App,
	"id" | "slug" | "name" | "organizationId" | "metadata"
>;

const referenceColumns = {
	id: apps.id,
	slug: apps.slug,
	name: apps.name,
	organizationId: apps.organizationId,
	metadata: apps.metadata,
};

/** Narrow organization-scoped seed projection for app-reference traversal. */
export async function listAppReferenceMetadataByOrganization(
	db: DbClient,
	organizationId: string,
): Promise<AppReferenceMetadataRow[]> {
	return db
		.select(referenceColumns)
		.from(apps)
		.where(eq(apps.organizationId, organizationId));
}

/** Narrow bulk projection for recursive app-reference traversal. */
export async function listAppReferenceMetadataBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<AppReferenceMetadataRow[]> {
	const normalizedSlugs = [
		...new Set(slugs.map((slug) => slug.trim().toLowerCase()).filter(Boolean)),
	];
	if (!normalizedSlugs.length) return [];
	return db
		.select(referenceColumns)
		.from(apps)
		.where(sql`${apps.slug} = ANY(${pgTextArray(normalizedSlugs)}::text[])`);
}

/**
 * Narrow bulk projection by app id, for `aggregateApps` entries that link by
 * their stable `appId` instead of a slug.
 */
export async function listAppReferenceMetadataByIds(
	db: DbClient,
	ids: string[],
): Promise<AppReferenceMetadataRow[]> {
	const uniqueIds = [...new Set(ids.filter(Boolean))];
	if (!uniqueIds.length) return [];
	return db
		.select(referenceColumns)
		.from(apps)
		.where(sql`${apps.id} = ANY(${pgTextArray(uniqueIds)}::text[])`);
}

export type PreviewSourceAppRow = AppReferenceMetadataRow & {
	sourceOrgSlug: string;
	sourceOrgTenantId: string | null;
};

function listPreviewSourceApps(db: DbClient, predicate: SQL) {
	return db
		.select({
			...referenceColumns,
			sourceOrgSlug: sql<string>`${organizations.slug}`.as("source_org_slug"),
			sourceOrgTenantId: sql<
				string | null
			>`${organizations.descopeTenantId}`.as("source_org_tenant_id"),
		})
		.from(apps)
		.innerJoin(organizations, eq(apps.organizationId, organizations.id))
		.where(predicate);
}

/** Resolve aggregate preview sources and their ownership in one set lookup. */
export async function listPreviewSourceAppsBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<PreviewSourceAppRow[]> {
	const normalizedSlugs = [
		...new Set(slugs.map((slug) => slug.trim().toLowerCase()).filter(Boolean)),
	];
	if (!normalizedSlugs.length) return [];
	return listPreviewSourceApps(
		db,
		sql`${apps.slug} = ANY(${pgTextArray(normalizedSlugs)}::text[])`,
	);
}

/** {@link listPreviewSourceAppsBySlugs} for entries that link by `appId`. */
export async function listPreviewSourceAppsByIds(
	db: DbClient,
	ids: string[],
): Promise<PreviewSourceAppRow[]> {
	const uniqueIds = [...new Set(ids.filter(Boolean))];
	if (!uniqueIds.length) return [];
	return listPreviewSourceApps(
		db,
		sql`${apps.id} = ANY(${pgTextArray(uniqueIds)}::text[])`,
	);
}
