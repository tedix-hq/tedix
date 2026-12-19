import type { DbClient } from "@tedix/db/client";
import { coreDb, scopedCoreQueryDb } from "@tedix/db/core-store/scope";

/** Preserve binding callers while selecting the request's core store.
 * Inside a Postgres scope the scoped client wins, so a D1 binding or client
 * can never silently read D1 there. */
export function skillRuntimeDb(db: D1Database | DbClient): DbClient {
	const scoped = scopedCoreQueryDb();
	if (scoped) return scoped as unknown as DbClient;
	return "prepare" in db ? coreDb({ DB: db }) : db;
}
