import type { D1Database } from "@cloudflare/workers-types";
import { scopedCoreQueryDb } from "../../core-store/scope";
import { coreStore } from "../../core-store/client-kind";
import type { DbQueryClient } from "../../query-client";

export type CmsDatabase = DbQueryClient | D1Database;

/** Legacy callers pass env.DB; only the scoped Postgres client may serve them. */
export function cmsQueryDb(db: CmsDatabase): DbQueryClient {
	if (db && !("prepare" in db) && coreStore(db) === "postgres") return db;
	const scoped = scopedCoreQueryDb();
	if (scoped) return scoped;
	throw new Error(
		"CMS control-plane queries require CORE_STORE=postgres and a Postgres client",
	);
}
