import { eq, inArray } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps as d1Apps } from "../schema/apps";

export async function listMcpSubscriptionTargetsForCatalogApp(
	db: DbClient,
	catalogAppId: string,
): Promise<Array<{ id: string; organizationId: string }>> {
	const apps = coreTable(db, d1Apps);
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
	const apps = coreTable(db, d1Apps);
	const rows = [];
	// D1 caps bound parameters at 100 per query.
	for (let start = 0; start < appIds.length; start += 90) {
		rows.push(
			...(await db
				.select({
					id: apps.id,
					slug: apps.slug,
					primaryDomain: apps.primaryDomain,
					customMcpDomain: apps.customMcpDomain,
				})
				.from(apps)
				.where(inArray(apps.id, appIds.slice(start, start + 90)))),
		);
	}
	return rows;
}
