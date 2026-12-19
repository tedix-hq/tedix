import { and, desc, eq, exists, sql } from "drizzle-orm";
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
import {
	tenantBundles as bundlesSchema,
	type NewTenantBundle,
} from "../../schema/tenant-bundles";
import { cmsDateTime, runCmsWrite, runCmsWriteBatch } from "../cms-write-batch";

export async function readCmsBundleGeneration(db: DbQueryClient, slug: string) {
	const bundles = coreTable(db, bundlesSchema);
	const [row] = await db
		.select({
			nextVersion:
				sql<number>`COALESCE(MAX(${bundles.version}), 0) + 1`.mapWith(Number),
			activeVersion: sql<
				number | null
			>`MAX(CASE WHEN ${bundles.isActive} = ${booleanValue(db, true)} THEN ${bundles.version} END)`.mapWith(
				Number,
			),
			activeEtag: sql<
				string | null
			>`MAX(CASE WHEN ${bundles.isActive} = ${booleanValue(db, true)} THEN ${bundles.etag} END)`,
			activeCount:
				sql<number>`COALESCE(SUM(CASE WHEN ${bundles.isActive} = ${booleanValue(db, true)} THEN 1 ELSE 0 END), 0)`.mapWith(
					Number,
				),
			hasArtifactsHistory:
				sql<number>`COALESCE(MAX(CASE WHEN ${bundles.sourceRevision} LIKE 'artifacts-commit:%' THEN 1 ELSE 0 END), 0)`.mapWith(
					Number,
				),
		})
		.from(bundles)
		.where(eq(bundles.slug, slug));
	return row!;
}

export async function getCmsBundle(
	db: DbQueryClient,
	slug: string,
	version: number,
) {
	const bundles = coreTable(db, bundlesSchema);
	const [row] = await db
		.select()
		.from(bundles)
		.where(and(eq(bundles.slug, slug), eq(bundles.version, version)))
		.limit(1);
	return row ?? null;
}

export async function reserveCmsBundle(
	db: DbQueryClient,
	bundle: NewTenantBundle,
) {
	const bundles = coreTable(db, bundlesSchema);
	await runCmsWrite(
		db,
		db
			.insert(bundles)
			.values(bundle)
			.onConflictDoNothing({ target: [bundles.slug, bundles.version] }),
	);
}

export async function listCmsBundleVersions(db: DbQueryClient, slug: string) {
	const bundles = coreTable(db, bundlesSchema);
	return db
		.select()
		.from(bundles)
		.where(eq(bundles.slug, slug))
		.orderBy(desc(bundles.version));
}

export async function deleteCmsBundles(db: DbQueryClient, slug: string) {
	const bundles = coreTable(db, bundlesSchema);
	await runCmsWrite(db, db.delete(bundles).where(eq(bundles.slug, slug)));
}

export interface ActivateCmsBundleParams {
	slug: string;
	targetId: string;
	expectedActiveVersion: number | null;
	carry: { previousEtag: string; targetEtag: string } | null;
}

/** Serialize publication with restore/retention writes and carry authority only on a winning CAS. */
export async function activateCmsBundle(
	db: DbQueryClient,
	input: ActivateCmsBundleParams,
) {
	const { slug, targetId, expectedActiveVersion: previous, carry } = input;
	const noRetention = sql`NOT EXISTS (SELECT 1 FROM cms_restore_permits maintenance
		WHERE maintenance.slug = ${slug} AND maintenance.kind = 'scheduled'
		AND (maintenance.id LIKE 'bundle-retention:%' OR maintenance.id LIKE 'lease:v1:bundle-retention:%'))`;
	const bundles = coreTable(db, bundlesSchema);
	const sites = coreTable(db, sitesSchema);
	const noActive = sql`NOT EXISTS (SELECT 1 FROM tenant_bundles active WHERE active.slug = ${slug} AND active.is_active = ${booleanValue(db, true)})`;
	const releaseCurrent = db
		.update(bundles)
		.set({ isActive: false })
		.where(
			and(
				eq(bundles.slug, slug),
				sql`${bundles.version} = ${previous}`,
				eq(bundles.isActive, true),
				noRetention,
				sql`EXISTS (SELECT 1 FROM tenant_bundles target WHERE target.id = ${targetId} AND target.slug = ${slug} AND target.is_active = ${booleanValue(db, false)})`,
				sql`NOT EXISTS (SELECT 1 FROM tenant_bundles active WHERE active.slug = ${slug} AND active.is_active = ${booleanValue(db, true)} AND active.version <> ${previous})`,
			),
		)
		.returning({ id: bundles.id });
	if (coreStore(db) === "postgres") {
		// Each write consumes the winning CAS's RETURNING rows, in one atomic statement.
		const released = db
			.$with("released", { id: bundles.id })
			.as(releaseCurrent.getSQL());
		const activated = db
			.$with("activated", { id: bundles.id, etag: bundles.etag })
			.as(
				db
					.update(bundles)
					.set({ isActive: true })
					.where(
						and(
							eq(bundles.id, targetId),
							eq(bundles.slug, slug),
							eq(bundles.isActive, false),
							noRetention,
							previous === null
								? noActive
								: exists(db.select({ id: released.id }).from(released)),
						),
					)
					.returning({ id: bundles.id, etag: bundles.etag })
					.getSQL(),
			);
		const carried = db.$with("carried", { id: sites.id }).as(
			db
				.update(sites)
				.set({
					config: jsonWrite(
						db,
						sites.config,
						["blog", "humanAssertionBundleEtag"],
						carry?.targetEtag ?? null,
					),
					updatedAt: cmsDateTime(db),
				})
				.where(
					and(
						eq(sites.slug, slug),
						eq(sites.status, "active"),
						eq(jsonType(db, sites.config, ["blog"]), "object"),
						sql`${jsonRead(db, sites.config, ["blog", "humanAssertionBundleEtag"])} = ${carry?.previousEtag ?? null}`,
						exists(
							db
								.select({ id: activated.id })
								.from(activated)
								.where(sql`${activated.etag} = ${carry?.targetEtag ?? null}`),
						),
					),
				)
				.returning({ id: sites.id })
				.getSQL(),
		);
		const statement = db
			.with(released, activated, carried)
			.select({
				activated: exists(
					db.select({ id: activated.id }).from(activated),
				).mapWith(Boolean),
				carried: exists(db.select({ id: carried.id }).from(carried)).mapWith(
					Boolean,
				),
			})
			.from(sql`(select 1) as cms_result`);
		const [rows] = await runCmsWriteBatch(db, [statement]);
		return rows[0]!;
	}
	const release =
		previous === null
			? db
					.update(bundles)
					.set({ isActive: bundles.isActive })
					.where(
						and(
							eq(bundles.id, targetId),
							eq(bundles.slug, slug),
							eq(bundles.isActive, false),
							noRetention,
							noActive,
						),
					)
					.returning({ id: bundles.id })
			: releaseCurrent;
	const activation = db
		.update(bundles)
		.set({ isActive: true })
		.where(
			and(
				eq(bundles.id, targetId),
				eq(bundles.slug, slug),
				eq(bundles.isActive, false),
				sql`changes() = 1`,
				noActive,
			),
		)
		.returning({ id: bundles.id });
	const marker = db
		.update(sites)
		.set({
			config: jsonWrite(
				db,
				sites.config,
				["blog", "humanAssertionBundleEtag"],
				carry?.targetEtag ?? null,
			),
			updatedAt: cmsDateTime(db),
		})
		.where(
			and(
				eq(sites.slug, slug),
				eq(sites.status, "active"),
				sql`changes() = 1`,
				eq(jsonType(db, sites.config, ["blog"]), "object"),
				sql`${jsonRead(db, sites.config, ["blog", "humanAssertionBundleEtag"])} = ${carry?.previousEtag ?? null}`,
				sql`(SELECT COUNT(*) FROM tenant_bundles b WHERE b.slug = ${sites.slug} AND b.is_active = 1) = 1`,
				sql`EXISTS (SELECT 1 FROM tenant_bundles b WHERE b.id = ${targetId} AND b.slug = ${sites.slug} AND b.is_active = 1 AND b.etag = ${carry?.targetEtag ?? null})`,
			),
		)
		.returning({ id: sites.id });
	const [, activated, carried] = await runCmsWriteBatch(db, [
		release,
		activation,
		marker,
	]);
	return { activated: activated.length === 1, carried: carried.length === 1 };
}

export async function readCmsFleetBundles(db: DbQueryClient, slug?: string) {
	const sites = coreTable(db, sitesSchema);
	const bundles = coreTable(db, bundlesSchema);
	return db
		.select({
			slug: bundles.slug,
			activeVersion: bundles.version,
			latestVersion:
				sql<number>`(SELECT MAX(latest.version) FROM tenant_bundles latest WHERE latest.slug = ${bundles.slug})`.mapWith(
					Number,
				),
			deployedAt: bundles.deployedAt,
			promptSummary: bundles.summary,
			defaultLocale: sql<
				string | null
			>`${jsonRead(db, sites.config, ["blog", "defaultLocale"])}`,
			cmsDomain: sites.customDomain,
			publicSiteUrl: sites.canonicalUrl,
			templateSlug: sites.templateSlug,
		})
		.from(bundles)
		.innerJoin(sites, eq(sites.slug, bundles.slug))
		.where(
			and(
				eq(bundles.isActive, true),
				slug === undefined ? undefined : eq(bundles.slug, slug),
			),
		)
		.orderBy(bundles.slug);
}
