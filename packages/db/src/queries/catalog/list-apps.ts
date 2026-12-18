import type { CatalogApp } from "../../schema/catalog";
import { readCatalogPage } from "./browse-page";
import type { ListCatalogAppsOptions } from "./list-app-filters";
import type { Database } from "./tool-source-policy";

/**
 * List catalog apps with filtering and pagination
 */
export async function listCatalogApps(
	db: Database,
	options: ListCatalogAppsOptions = {},
): Promise<{
	apps: CatalogApp[];
	total: number;
}> {
	const { apps, total } = await readCatalogPage(db, options, false);
	return { apps, total };
}
