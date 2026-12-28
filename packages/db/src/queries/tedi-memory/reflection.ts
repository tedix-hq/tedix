import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { tedis } from "../../schema-pg/tables/tedis";

function recentlyActiveTediFilter(params: { since: string }) {
	// Reflection is off only when `runtime_overrides.memoryReflection` is the
	// boolean false, matching `memoryReflectionEnabled`.
	return and(
		eq(tedis.status, "active"),
		gt(tedis.lastActivityAt, params.since),
		sql`(${tedis.runtimeOverrides} -> 'memoryReflection') IS DISTINCT FROM 'false'::jsonb`,
	);
}

/**
 * Active tedis, in any organization, with runtime activity since `since`
 * whose memory reflection is not turned off, in a stable order (by id) so a
 * caller can page through all of them across runs with `offset`.
 */
export async function listReflectionTedis(
	db: DbQueryClient,
	params: { since: string; limit: number; offset?: number },
) {
	return db
		.select({
			orgId: tedis.organizationId,
			tediId: tedis.id,
			slug: tedis.slug,
			runtimeOverrides: tedis.runtimeOverrides,
		})
		.from(tedis)
		.where(recentlyActiveTediFilter(params))
		.orderBy(asc(tedis.id))
		.limit(params.limit)
		.offset(params.offset ?? 0);
}

export async function countReflectionTedis(
	db: DbQueryClient,
	params: { since: string },
): Promise<number> {
	const [row] = await db
		.select({ total: sql<number>`count(*)`.mapWith(Number) })
		.from(tedis)
		.where(recentlyActiveTediFilter(params));
	return row?.total ?? 0;
}
