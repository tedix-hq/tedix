import { and, asc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps } from "../../schema-pg/tables/access";
import { tedis } from "../../schema-pg/tables/tedis";
import { pgTextArray } from "../../core-store/pg-sql";

export async function listRuntimeAppSlugs(db: DbClient, slugs: string[]) {
	if (!slugs.length) return [];
	return db
		.select({ slug: apps.slug })
		.from(apps)
		.where(sql`${apps.slug} = ANY(${pgTextArray(slugs)}::text[])`);
}

export async function getRuntimeTediSlug(
	db: DbClient,
	organizationId: string,
	tediId: string,
) {
	const [row] = await db
		.select({ slug: tedis.slug })
		.from(tedis)
		.where(and(eq(tedis.id, tediId), eq(tedis.organizationId, organizationId)))
		.limit(1);
	return row ?? null;
}

export async function listRuntimeGatewayApps(
	db: DbClient,
	organizationId: string,
) {
	const limit = 500;
	const rows = await db
		.select({
			organization_id: apps.organizationId,
			slug: apps.slug,
			metadata: apps.metadata,
		})
		.from(apps)
		.where(eq(apps.organizationId, organizationId))
		.orderBy(asc(apps.slug))
		.limit(limit + 1);
	if (rows.length <= limit) return rows;

	console.warn("runtime_gateway_apps_truncated", { organizationId, limit });
	return rows.slice(0, limit);
}
