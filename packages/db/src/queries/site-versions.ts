import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { SiteVersionReport } from "@tedix/api-contract/schemas/site-versions";
import { projects, workItems } from "../schema-pg/tables/work";

export async function findSiteUpgradeWork(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
	title: string,
) {
	const [row] = await db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.projectId, projectId),
				eq(workItems.title, title),
			),
		)
		.orderBy(workItems.createdAt)
		.limit(1);
	return row?.id ?? null;
}

export async function listSiteVersionProjects(
	db: DbQueryClient,
	orgId?: string,
) {
	return db
		.select()
		.from(projects)
		.where(
			and(
				isNull(projects.archivedAt),
				orgId ? eq(projects.orgId, orgId) : undefined,
				sql`${projects.metadata} #> '{siteVersionCheck,enabled}' IN ('true'::jsonb, '1'::jsonb)`,
			),
		)
		.orderBy(projects.id);
}

export async function saveSiteVersionReport(
	db: DbQueryClient,
	projectId: string,
	orgId: string,
	report: SiteVersionReport,
) {
	await db
		.update(projects)
		.set({
			metadata: sql`jsonb_set(coalesce(${projects.metadata}, '{}'::jsonb), '{siteVersionReport}', ${sql.param(report, projects.metadata)}::jsonb)`,
		})
		.where(and(eq(projects.id, projectId), eq(projects.orgId, orgId)));
}
