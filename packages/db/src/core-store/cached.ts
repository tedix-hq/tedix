import type { DbClient } from "../client";
import {
	coreConnectionString,
	createCoreStore,
	type CoreStoreEnv,
} from "./client";

/**
 * Explicitly stale-tolerant display reads only. A Hyperdrive cache is not
 * cleared by writes (60 s by default) and a replica lags its primary, so a
 * read here can miss a write that has already committed. Keep authorization,
 * leases, budgets, policy, writes and any list a client refetches after its
 * own write on the caller's primary client; never replace the ambient
 * core-store scope. Installations without a cached binding or replica URL
 * retain their primary read behavior.
 */
export async function withCachedCoreRead<T>(
	env: CoreStoreEnv,
	primary: DbClient,
	label: string,
	read: (db: DbClient) => Promise<T>,
): Promise<T> {
	if (env.CORE_STORE !== "postgres" || !coreConnectionString(env, true))
		return read(primary);
	const store = await createCoreStore({
		CORE_STORE: "postgres",
		...(env.CORE_HYPERDRIVE_CACHED
			? { CORE_HYPERDRIVE: env.CORE_HYPERDRIVE_CACHED }
			: { CORE_DATABASE_URL: env.CORE_DATABASE_CACHED_URL }),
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
