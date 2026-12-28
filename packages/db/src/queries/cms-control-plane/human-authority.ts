import { and, eq, exists, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema-pg/tables/access";
import { cmsSites as sites } from "../../schema-pg/tables/cms";
import { tenantBundles as bundles } from "../../schema-pg/tables/mcp";
import { cmsDateTime, runCmsWrite } from "../cms-write-batch";

/** One statement observes tenant authority and the immutable active generation. */
export async function getCmsHumanAuthorityRow(db: DbQueryClient, slug: string) {
	const [row] = await db
		.select({
			siteId: sites.id,
			status: sites.status,
			ownerTenantId: organizations.descopeTenantId,
			explicitTenantId: sql`${sites.config} #> '{"blog","authDescopeTenantId"}'::text[]`,
			retiredAt: sql`${organizations.metadata} #>> '{"retiredAt"}'::text[]`,
			humanAssertionBundleEtag: sql`${sites.config} #> '{"blog","humanAssertionBundleEtag"}'::text[]`,
			blogType: sql`jsonb_typeof(${sites.config} #> '{"blog"}'::text[])`,
			activeBundleCount:
				sql<number>`(SELECT COUNT(*) FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = true)`.mapWith(
					Number,
				),
			activeVersion: sql<
				number | null
			>`(SELECT b.version FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = true LIMIT 1)`.mapWith(
				Number,
			),
			activeBundleEtag: sql<
				string | null
			>`(SELECT b.etag FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = true LIMIT 1)`,
			r2Prefix: sql<
				string | null
			>`(SELECT b.r2_prefix FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = true LIMIT 1)`,
			mainModule: sql<
				string | null
			>`(SELECT b.main_module FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = true LIMIT 1)`,
			modulesJson: sql<unknown>`(SELECT b.modules_json FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = true LIMIT 1)`,
		})
		.from(sites)
		.innerJoin(organizations, eq(organizations.id, sites.organizationId))
		.where(eq(sites.slug, slug.toLowerCase()))
		.limit(1);
	if (!row) return null;
	return {
		...row,
		modulesJson:
			typeof row.modulesJson === "string"
				? row.modulesJson
				: row.modulesJson == null
					? null
					: JSON.stringify(row.modulesJson),
	};
}

export interface CmsHumanAuthMarkerParams {
	slug: string;
	expectedSiteId: string;
	expectedTenantId: string;
	expectedVersion: number;
	expectedBundleEtag: string;
	expectedCurrentMarker: string | null;
	enabled: boolean;
}

export async function compareAndSetCmsHumanAuthMarker(
	db: DbQueryClient,
	input: CmsHumanAuthMarkerParams,
) {
	const marker = sql`${sites.config} #>> '{"blog","humanAssertionBundleEtag"}'::text[]`;
	const removed = sql`${sites.config} #- '{blog,humanAssertionBundleEtag}'`;
	const rows = await runCmsWrite(
		db,
		db
			.update(sites)
			.set({
				config: input.enabled
					? sql`jsonb_set(jsonb_set(coalesce(${sites.config}, '{}'::jsonb), '{"blog"}'::text[], coalesce(${sites.config} #> '{"blog"}'::text[], '{}'::jsonb), true), '{"blog","humanAssertionBundleEtag"}'::text[], ${JSON.stringify(input.expectedBundleEtag)}::text::jsonb, true)`
					: removed,
				updatedAt: cmsDateTime(db),
			})
			.where(
				and(
					eq(sites.id, input.expectedSiteId),
					eq(sites.slug, input.slug.toLowerCase()),
					eq(sites.status, "active"),
					sql`jsonb_typeof(${sites.config} #> '{"blog"}'::text[]) = 'object'`,
					input.expectedCurrentMarker === null
						? isNull(marker)
						: eq(marker, input.expectedCurrentMarker),
					sql`(SELECT COUNT(*) FROM ${bundles} b WHERE b.slug = ${sites.slug} AND b.is_active = true) = 1`,
					exists(
						db
							.select({ id: bundles.id })
							.from(bundles)
							.where(
								and(
									eq(bundles.slug, sites.slug),
									eq(bundles.isActive, true),
									eq(bundles.version, input.expectedVersion),
									eq(bundles.etag, input.expectedBundleEtag),
								),
							),
					),
					exists(
						db
							.select({ id: organizations.id })
							.from(organizations)
							.where(
								and(
									eq(organizations.id, sites.organizationId),
									isNull(
										sql`${organizations.metadata} #>> '{"retiredAt"}'::text[]`,
									),
									sql`COALESCE(NULLIF(${sites.config} #>> '{"blog","authDescopeTenantId"}'::text[], ''), ${organizations.descopeTenantId}) = ${input.expectedTenantId}`,
								),
							),
					),
				),
			)
			.returning({ id: sites.id }),
	);
	return rows.length === 1;
}

export async function readCmsHumanAuthMarker(db: DbQueryClient, slug: string) {
	const [row] = await db
		.select({
			marker: sql`${sites.config} #>> '{"blog","humanAssertionBundleEtag"}'::text[]`,
		})
		.from(sites)
		.where(and(eq(sites.slug, slug), eq(sites.status, "active")))
		.limit(1);
	return row?.marker ?? null;
}
