import { and, asc, eq, gt, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { booleanValue, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { tedis as schemaTedis } from "../../schema/tedis";

function recentlyActiveTediFilter(
	db: DbQueryClient,
	tedis: typeof schemaTedis,
	params: { since: string },
) {
	// Reflection is off only when `runtime_overrides.memoryReflection` is the
	// boolean false, matching `memoryReflectionEnabled`.
	const path = ["memoryReflection"];
	const reflectionOff = sql`coalesce(${jsonType(db, tedis.runtimeOverrides, path)} = 'boolean' AND ${jsonRead(db, tedis.runtimeOverrides, path, "boolean")} = ${booleanValue(db, false)}, ${booleanValue(db, false)})`;
	return and(
		eq(tedis.status, "active"),
		gt(tedis.lastActivityAt, params.since),
		sql`NOT ${reflectionOff}`,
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
	const tedis = coreTable(db, schemaTedis);
	return db
		.select({
			orgId: tedis.organizationId,
			tediId: tedis.id,
			slug: tedis.slug,
			runtimeOverrides: tedis.runtimeOverrides,
		})
		.from(tedis)
		.where(recentlyActiveTediFilter(db, tedis, params))
		.orderBy(asc(tedis.id))
		.limit(params.limit)
		.offset(params.offset ?? 0);
}

export async function countReflectionTedis(
	db: DbQueryClient,
	params: { since: string },
): Promise<number> {
	const tedis = coreTable(db, schemaTedis);
	const [row] = await db
		.select({ total: sql<number>`count(*)`.mapWith(Number) })
		.from(tedis)
		.where(recentlyActiveTediFilter(db, tedis, params));
	return row?.total ?? 0;
}
