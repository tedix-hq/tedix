import { coreStore } from "../../core-store/client-kind";
import type { DbQueryClient } from "../../query-client";

export type CmsDatabase = DbQueryClient;

/** Control-plane queries run on the core Postgres client only. */
export function cmsQueryDb(db: CmsDatabase): DbQueryClient {
	if (coreStore(db) === "postgres") return db;
	throw new Error(
		"CMS control-plane queries require CORE_STORE=postgres and a Postgres client",
	);
}
