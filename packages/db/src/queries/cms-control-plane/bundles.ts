import { and, desc, eq, exists, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { cmsSites as sites } from "../../schema-pg/tables/cms";
import { tenantBundles as bundles } from "../../schema-pg/tables/mcp";
import type { NewTenantBundle } from "../../schema/tenant-bundles";
import { cmsDateTime, runCmsWrite, runCmsWriteBatch } from "../cms-write-batch";

export async function readCmsBundleGeneration(db: DbQueryClient, slug: string) {
	const [row] = await db
		.select({
			nextVersion:
				sql<number>`COALESCE(MAX(${bundles.version}), 0) + 1`.mapWith(Number),
			activeVersion: sql<
				number | null
			>`MAX(CASE WHEN ${bundles.isActive} = true THEN ${bundles.version} END)`.mapWith(
				Number,
			),
			activeEtag: sql<
				string | null
			>`MAX(CASE WHEN ${bundles.isActive} = true THEN ${bundles.etag} END)`,
			activeCount:
				sql<number>`COALESCE(SUM(CASE WHEN ${bundles.isActive} = true THEN 1 ELSE 0 END), 0)`.mapWith(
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
	await runCmsWrite(
		db,
		db
			.insert(bundles)
			.values(bundle)
			.onConflictDoNothing({ target: [bundles.slug, bundles.version] }),
	);
}

/** Replace one exact source identity; a bundle's files and etag never change. */
export async function replaceCmsBundleSourceRevision(
	db: DbQueryClient,
	input: {
		slug: string;
		version: number;
		etag: string;
		from: string;
		to: string;
	},
) {
	await runCmsWrite(
		db,
		db
			.update(bundles)
			.set({ sourceRevision: input.to })
			.where(
				and(
					eq(bundles.slug, input.slug),
					eq(bundles.version, input.version),
					eq(bundles.etag, input.etag),
					eq(bundles.sourceRevision, input.from),
				),
			),
	);
}

export async function listCmsBundleVersions(db: DbQueryClient, slug: string) {
	return db
		.select()
		.from(bundles)
		.where(eq(bundles.slug, slug))
		.orderBy(desc(bundles.version));
}

export async function deleteCmsBundles(db: DbQueryClient, slug: string) {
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
	const noActive = sql`NOT EXISTS (SELECT 1 FROM tenant_bundles active WHERE active.slug = ${slug} AND active.is_active = true)`;
	const releaseCurrent = db
		.update(bundles)
		.set({ isActive: false })
		.where(
			and(
				eq(bundles.slug, slug),
				sql`${bundles.version} = ${previous}`,
				eq(bundles.isActive, true),
				noRetention,
				sql`EXISTS (SELECT 1 FROM tenant_bundles target WHERE target.id = ${targetId} AND target.slug = ${slug} AND target.is_active = false)`,
				sql`NOT EXISTS (SELECT 1 FROM tenant_bundles active WHERE active.slug = ${slug} AND active.is_active = true AND active.version <> ${previous})`,
			),
		)
		.returning({ id: bundles.id });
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
				config: sql`jsonb_set(jsonb_set(coalesce(${sites.config}, '{}'::jsonb), '{"blog"}'::text[], coalesce(${sites.config} #> '{"blog"}'::text[], '{}'::jsonb), true), '{"blog","humanAssertionBundleEtag"}'::text[], ${JSON.stringify(carry?.targetEtag ?? null)}::text::jsonb, true)`,
				updatedAt: cmsDateTime(db),
			})
			.where(
				and(
					eq(sites.slug, slug),
					eq(sites.status, "active"),
					sql`jsonb_typeof(${sites.config} #> '{"blog"}'::text[]) = 'object'`,
					sql`${sites.config} #>> '{"blog","humanAssertionBundleEtag"}'::text[] = ${carry?.previousEtag ?? null}`,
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

export async function readCmsFleetBundles(db: DbQueryClient, slug?: string) {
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
			>`${sites.config} #>> '{"blog","defaultLocale"}'::text[]`,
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
