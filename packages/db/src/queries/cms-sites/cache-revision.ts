import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { cmsSites as schemaCmsSites } from "../../schema/cms-sites";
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
	const cmsSites = coreTable(db, schemaCmsSites);
	if (
		input.entryBucket !== undefined &&
		(!Number.isInteger(input.entryBucket) ||
			input.entryBucket < 0 ||
			input.entryBucket >= 64)
	)
		throw new Error("Invalid CMS page cache entry bucket");
	const revisionPath =
		input.entryBucket === undefined
			? "$.pageCacheSharedRevision"
			: `$.pageCacheEntryRevisions."${input.entryBucket}"`;
	const config = sql`coalesce(${cmsSites.config}, '{}'::jsonb)`;
	const pgRevision = sql`${config} || jsonb_build_object('pageCacheRevision', ${input.revision}::text)`;
	const pgConfig =
		input.entryBucket === undefined
			? sql`${pgRevision} || jsonb_build_object('pageCacheSharedRevision', ${input.revision}::text)`
			: sql`jsonb_set(${pgRevision}, '{pageCacheEntryRevisions}', coalesce(${config}->'pageCacheEntryRevisions', '{}'::jsonb) || jsonb_build_object(${String(input.entryBucket)}::text, ${input.revision}::text), true)`;
	await runCmsWrite(
		db,
		db
			.update(cmsSites)
			.set({
				config:
					coreStore(db) === "d1"
						? sql`json_set(coalesce(${cmsSites.config}, '{}'), '$.pageCacheRevision', ${input.revision}, ${revisionPath}, ${input.revision})`
						: pgConfig,
			})
			.where(
				and(
					eq(cmsSites.id, input.siteId),
					eq(cmsSites.slug, input.slug),
					eq(cmsSites.restoreEpoch, input.restoreEpoch),
					coreStore(db) === "d1"
						? sql`json_extract(${cmsSites.config}, '$.pageCacheRevision') IS NOT ${input.revision}`
						: sql`${jsonRead(db, cmsSites.config, ["pageCacheRevision"])} IS DISTINCT FROM ${input.revision}`,
				),
			),
	);
}
