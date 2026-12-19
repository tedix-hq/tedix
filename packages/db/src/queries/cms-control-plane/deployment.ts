import { and, eq, isNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { cmsSites as sitesSchema } from "../../schema/cms-sites";
import { organizations as organizationsSchema } from "../../schema/organizations";
import { runCmsWrite } from "../cms-write-batch";

export async function getCmsDeploymentRoute(db: DbQueryClient, slug: string) {
	const sites = coreTable(db, sitesSchema);
	const [row] = await db
		.select({ templateSlug: sites.templateSlug, publicUrl: sites.canonicalUrl })
		.from(sites)
		.where(eq(sites.slug, slug))
		.limit(1);
	return row ?? null;
}

export async function getCmsTemplateOwner(db: DbQueryClient, slug: string) {
	const sites = coreTable(db, sitesSchema);
	const organizations = coreTable(db, organizationsSchema);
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
				isNull(jsonRead(db, organizations.metadata, ["retiredAt"])),
			),
		)
		.limit(1);
	return row ? { ...row, metaTemplateSlug: null } : null;
}

export async function readCmsDeployAdmission(
	db: DbQueryClient,
	site: { siteId: string; slug: string; restoreEpoch: number },
) {
	const sites = coreTable(db, sitesSchema);
	const [row] = await db
		.select({ jobId: jsonRead(db, sites.config, ["deployAdmission"]) })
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
	const sites = coreTable(db, sitesSchema);
	const admission = jsonRead(db, sites.config, ["deployAdmission"]);
	const rows = await runCmsWrite(
		db,
		db
			.update(sites)
			.set({ config: jsonWrite(db, sites.config, ["deployAdmission"], jobId) })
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
