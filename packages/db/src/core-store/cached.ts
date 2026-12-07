import type { DbClient } from "../client";
import { createCoreStore, type CoreStoreEnv } from "./client";

/**
 * Explicitly stale-tolerant display reads only. Keep authorization and writes
 * on the caller's primary client; never replace the ambient core-store scope.
 * Installations without a cached binding retain their primary read behavior.
 */
export async function withCachedCoreRead<T>(
	env: CoreStoreEnv,
	primary: DbClient,
	label: string,
	read: (db: DbClient) => Promise<T>,
): Promise<T> {
	if (env.CORE_STORE !== "postgres" || !env.CORE_HYPERDRIVE_CACHED)
		return read(primary);
	const store = await createCoreStore({
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: env.CORE_HYPERDRIVE_CACHED,
	});
	const startedAt = Date.now();
	try {
		return await read(store.db);
	} finally {
		// Count even small read groups; core_store_scope only logs heavy scopes.
		console.info({
			event: "core_store_cached_read",
			label,
			queries: store.stats?.queries ?? 0,
			wallMs: Date.now() - startedAt,
		});
		await store.close();
	}
}
