import { and, eq, exists, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { cmsSites as sitesSchema } from "../../schema/cms-sites";
import { organizations as organizationsSchema } from "../../schema/organizations";
import { tenantBundles as bundlesSchema } from "../../schema/tenant-bundles";
import { cmsDateTime, runCmsWrite } from "../cms-write-batch";

/** One statement observes tenant authority and the immutable active generation. */
export async function getCmsHumanAuthorityRow(db: DbQueryClient, slug: string) {
	const sites = coreTable(db, sitesSchema);
	const organizations = coreTable(db, organizationsSchema);
	const enabled = booleanValue(db, true);
	const [row] = await db
		.select({
			siteId: sites.id,
			status: sites.status,
			ownerTenantId: organizations.descopeTenantId,
			explicitTenantId: jsonRead(
				db,
				sites.config,
				["blog", "authDescopeTenantId"],
				"json",
			),
			retiredAt: jsonRead(db, organizations.metadata, ["retiredAt"]),
			humanAssertionBundleEtag: jsonRead(
				db,
				sites.config,
				["blog", "humanAssertionBundleEtag"],
				"json",
			),
			blogType: jsonType(db, sites.config, ["blog"]),
			activeBundleCount:
				sql<number>`(SELECT COUNT(*) FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = ${enabled})`.mapWith(
					Number,
				),
			activeVersion: sql<
				number | null
			>`(SELECT b.version FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = ${enabled} LIMIT 1)`.mapWith(
				Number,
			),
			activeBundleEtag: sql<
				string | null
			>`(SELECT b.etag FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = ${enabled} LIMIT 1)`,
			r2Prefix: sql<
				string | null
			>`(SELECT b.r2_prefix FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = ${enabled} LIMIT 1)`,
			mainModule: sql<
				string | null
			>`(SELECT b.main_module FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = ${enabled} LIMIT 1)`,
			modulesJson: sql<unknown>`(SELECT b.modules_json FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = ${enabled} LIMIT 1)`,
		})
		.from(sites)
		.innerJoin(organizations, eq(organizations.id, sites.organizationId))
		.where(eq(sites.slug, slug.toLowerCase()))
		.limit(1);
	if (!row) return null;
	// SQLite returns JSON text for objects/arrays; PostgreSQL returns decoded JSON.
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
	const sites = coreTable(db, sitesSchema);
	const organizations = coreTable(db, organizationsSchema);
	const bundles = coreTable(db, bundlesSchema);
	const marker = jsonRead(db, sites.config, [
		"blog",
		"humanAssertionBundleEtag",
	]);
	const removed =
		coreStore(db) === "postgres"
			? sql`${sites.config} #- '{blog,humanAssertionBundleEtag}'`
			: sql`json_remove(${sites.config}, '$.blog.humanAssertionBundleEtag')`;
	const rows = await runCmsWrite(
		db,
		db
			.update(sites)
			.set({
				config: input.enabled
					? jsonWrite(
							db,
							sites.config,
							["blog", "humanAssertionBundleEtag"],
							input.expectedBundleEtag,
						)
					: removed,
				updatedAt: cmsDateTime(db),
			})
			.where(
				and(
					eq(sites.id, input.expectedSiteId),
					eq(sites.slug, input.slug.toLowerCase()),
					eq(sites.status, "active"),
					eq(jsonType(db, sites.config, ["blog"]), "object"),
					input.expectedCurrentMarker === null
						? isNull(marker)
						: eq(marker, input.expectedCurrentMarker),
					sql`(SELECT COUNT(*) FROM ${bundles} b WHERE b.slug = ${sites.slug} AND b.is_active = ${booleanValue(db, true)}) = 1`,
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
									isNull(jsonRead(db, organizations.metadata, ["retiredAt"])),
									sql`COALESCE(NULLIF(${jsonRead(db, sites.config, ["blog", "authDescopeTenantId"])}, ''), ${organizations.descopeTenantId}) = ${input.expectedTenantId}`,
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
	const sites = coreTable(db, sitesSchema);
	const [row] = await db
		.select({
			marker: jsonRead(db, sites.config, ["blog", "humanAssertionBundleEtag"]),
		})
		.from(sites)
		.where(and(eq(sites.slug, slug), eq(sites.status, "active")))
		.limit(1);
	return row?.marker ?? null;
}
