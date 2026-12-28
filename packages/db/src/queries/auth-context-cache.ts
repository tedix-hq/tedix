import { eq } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { authContextCacheState } from "../schema-pg/tables/sign-ins";

export async function readAuthContextCacheVersion(db: DbQueryClient) {
	const [row] = await db
		.select({ version: authContextCacheState.version })
		.from(authContextCacheState)
		.where(eq(authContextCacheState.id, 1));
	return row?.version;
}

/** Logical eviction in every colo, including Cache API entries we cannot delete remotely. */
export async function invalidateAuthContextCache(db: DbQueryClient) {
	await db
		.update(authContextCacheState)
		.set({ version: crypto.randomUUID() })
		.where(eq(authContextCacheState.id, 1));
}

/** Present only after every identity/routing invalidation trigger is installed. */
export async function readIdentityRoutingCacheVersion(db: DbQueryClient) {
	const [row] = await db
		.select({ version: authContextCacheState.version })
		.from(authContextCacheState)
		.where(eq(authContextCacheState.id, 2));
	return row?.version;
}
