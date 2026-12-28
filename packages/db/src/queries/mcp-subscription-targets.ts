import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { pgTextArray } from "../core-store/pg-sql";
import { apps } from "../schema-pg/tables/access";

export async function listMcpSubscriptionTargetsForCatalogApp(
	db: DbClient,
	catalogAppId: string,
): Promise<Array<{ id: string; organizationId: string }>> {
	return db
		.select({ id: apps.id, organizationId: apps.organizationId })
		.from(apps)
		.where(eq(apps.catalogAppId, catalogAppId));
}

/** The addresses each app is resolved by, so its cached routing can be purged. */
export async function listMcpInventoryApps(
	db: DbClient,
	appIds: readonly string[],
): Promise<
	Array<{
		id: string;
		slug: string;
		primaryDomain: string | null;
		customMcpDomain: string | null;
	}>
> {
	if (!appIds.length) return [];
	return db
		.select({
			id: apps.id,
			slug: apps.slug,
			primaryDomain: apps.primaryDomain,
			customMcpDomain: apps.customMcpDomain,
		})
		.from(apps)
		.where(sql`${apps.id} = ANY(${pgTextArray(appIds)}::text[])`);
}
