import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { cmsSites } from "../../schema-pg/tables/cms";
import { runCmsWrite } from "../cms-write-batch";

export interface RotateCmsSitePageCacheRevisionParams {
	siteId: string;
	slug: string;
	restoreEpoch: number;
	revision: string;
	/** Fixed-size entry bucket; absent means dependencies could not be narrowed. */
	entryBucket?: number;
}

export async function rotateCmsSitePageCacheRevision(
	db: DbQueryClient,
	input: RotateCmsSitePageCacheRevisionParams,
): Promise<void> {
	if (
		input.entryBucket !== undefined &&
		(!Number.isInteger(input.entryBucket) ||
			input.entryBucket < 0 ||
			input.entryBucket >= 64)
	)
		throw new Error("Invalid CMS page cache entry bucket");
	const config = sql`coalesce(${cmsSites.config}, '{}'::jsonb)`;
	const withRevision = sql`${config} || jsonb_build_object('pageCacheRevision', ${input.revision}::text)`;
	const nextConfig =
		input.entryBucket === undefined
			? sql`${withRevision} || jsonb_build_object('pageCacheSharedRevision', ${input.revision}::text)`
			: sql`jsonb_set(${withRevision}, '{pageCacheEntryRevisions}', coalesce(${config}->'pageCacheEntryRevisions', '{}'::jsonb) || jsonb_build_object(${String(input.entryBucket)}::text, ${input.revision}::text), true)`;
	await runCmsWrite(
		db,
		db
			.update(cmsSites)
			.set({ config: nextConfig })
			.where(
				and(
					eq(cmsSites.id, input.siteId),
					eq(cmsSites.slug, input.slug),
					eq(cmsSites.restoreEpoch, input.restoreEpoch),
					sql`${cmsSites.config} #>> '{pageCacheRevision}'::text[] IS DISTINCT FROM ${input.revision}`,
				),
			),
	);
}
