import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema-pg/tables/access";
import { cmsSites as sites } from "../../schema-pg/tables/cms";
import { runCmsWrite } from "../cms-write-batch";

export async function getCmsDeploymentRoute(db: DbQueryClient, slug: string) {
	const [row] = await db
		.select({ templateSlug: sites.templateSlug, publicUrl: sites.canonicalUrl })
		.from(sites)
		.where(eq(sites.slug, slug))
		.limit(1);
	return row ?? null;
}

export async function getCmsTemplateOwner(db: DbQueryClient, slug: string) {
	const [row] = await db
		.select({
			organizationId: organizations.id,
			blogTemplateSlug: sites.templateSlug,
		})
		.from(sites)
		.innerJoin(organizations, eq(sites.organizationId, organizations.id))
		.where(
			and(
				eq(sites.slug, slug.toLowerCase()),
				eq(sites.status, "active"),
				isNull(sql`${organizations.metadata} #>> '{"retiredAt"}'::text[]`),
			),
		)
		.limit(1);
	return row ? { ...row, metaTemplateSlug: null } : null;
}

export async function readCmsDeployAdmission(
	db: DbQueryClient,
	site: { siteId: string; slug: string; restoreEpoch: number },
) {
	const [row] = await db
		.select({
			jobId: sql`${sites.config} #>> '{"deployAdmission"}'::text[]`,
		})
		.from(sites)
		.where(
			and(
				eq(sites.id, site.siteId),
				eq(sites.slug, site.slug),
				eq(sites.restoreEpoch, site.restoreEpoch),
				eq(sites.status, "active"),
			),
		)
		.limit(1);
	if (!row) throw new Error("CMS deploy site changed during admission");
	return row.jobId as string | null;
}

export async function compareAndSetCmsDeployAdmission(
	db: DbQueryClient,
	site: { siteId: string; slug: string; restoreEpoch: number },
	previous: string | null,
	jobId: string,
) {
	const admission = sql`${sites.config} #>> '{"deployAdmission"}'::text[]`;
	const rows = await runCmsWrite(
		db,
		db
			.update(sites)
			.set({
				config: sql`jsonb_set(coalesce(${sites.config}, '{}'::jsonb), '{"deployAdmission"}'::text[], ${JSON.stringify(jobId)}::text::jsonb, true)`,
			})
			.where(
				and(
					eq(sites.id, site.siteId),
					eq(sites.slug, site.slug),
					eq(sites.restoreEpoch, site.restoreEpoch),
					eq(sites.status, "active"),
					previous === null ? isNull(admission) : eq(admission, previous),
				),
			)
			.returning({ id: sites.id }),
	);
	return rows.length === 1;
}
