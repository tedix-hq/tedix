import { and, asc, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps, tedis } from "../../schema-pg/core";
import { coreStore, pgTextArray } from "../../core-store/dialect";

function requireGatewayPostgres(db: DbClient) {
	if (coreStore(db) !== "postgres")
		throw new Error("Skill gateway lookups require CORE_STORE=postgres");
}

export async function listRuntimeAppSlugs(db: DbClient, slugs: string[]) {
	if (!slugs.length) return [];
	requireGatewayPostgres(db);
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
	requireGatewayPostgres(db);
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
	requireGatewayPostgres(db);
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
