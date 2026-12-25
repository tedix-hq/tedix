import type { DbClient } from "@tedix/db/client";
import { coreDb, scopedCoreQueryDb } from "@tedix/db/core-store/scope";

/** The current scope's core store client. A client passed in is used only
 * outside a scope, so one captured earlier never outlives its own scope. */
export function skillRuntimeDb(db?: DbClient): DbClient {
	const scoped = scopedCoreQueryDb();
	if (scoped) return scoped as unknown as DbClient;
	return db ?? coreDb({});
}
