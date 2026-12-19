import { scopedCoreQueryDb } from "../../core-store/scope";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";

export type CmsDatabase =
	| DbQueryClient
	| Parameters<typeof createDbQueryClient>[0];

/**
 * Core callers supply the selected client. A raw D1 binding still works on
 * D1, but inside a Postgres core-store scope it resolves to that scope's
 * client, so a caller that passes env.DB cannot split data from Postgres.
 */
export function cmsQueryDb(db: CmsDatabase): DbQueryClient {
	if (db && !("prepare" in db)) return db;
	// A Postgres environment may have no D1 binding at all.
	return scopedCoreQueryDb() ?? createDbQueryClient(db);
}
