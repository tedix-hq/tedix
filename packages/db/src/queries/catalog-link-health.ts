import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

const BROKEN_LINK = sql`a.catalog_app_id IS NOT NULL
	AND NOT EXISTS (SELECT 1 FROM catalog.app_catalog c WHERE c.id = a.catalog_app_id)`;

/** The state of all catalog links now. */
export async function countCatalogLinks(
	db: DbQueryClient,
	createdSince: string,
): Promise<{
	brokenLinks: number;
	linkedApps: number;
	linkedAppsCreatedSince: number;
	disabledEntriesWithoutSlug: number;
}> {
	const [counts] = (await db.all(sql`
		SELECT (count(*) FILTER (WHERE ${BROKEN_LINK}))::int AS "brokenLinks",
			count(*)::int AS "linkedApps",
			(count(*) FILTER (WHERE a.created_at >= ${createdSince}))::int AS "linkedAppsCreatedSince",
			(SELECT count(*) FROM catalog.app_catalog WHERE status = 'DISABLED' AND slug IS NULL)::int AS "disabledEntriesWithoutSlug"
		FROM public.apps a WHERE a.catalog_app_id IS NOT NULL`)) as Awaited<
		ReturnType<typeof countCatalogLinks>
	>[];
	return counts!;
}
