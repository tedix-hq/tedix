import { getTableName } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreStore, registerCoreStore } from "./dialect";
import type { CoreStoreStats } from "./postgres";
import { postgresTable } from "./postgres-tables";

export interface CoreStoreEnv {
	/** "d1" (default) or "postgres"; a Worker var, so typed as string and checked here. */
	CORE_STORE?: string;
	DB?: D1Database;
	CORE_HYPERDRIVE?: Pick<Hyperdrive, "connectionString">;
	CORE_HYPERDRIVE_CACHED?: Pick<Hyperdrive, "connectionString">;
	/**
	 * Self-hosted installations without Hyperdrive: a secret Postgres
	 * connection string. Used only when CORE_HYPERDRIVE is absent, so a
	 * Cloudflare installation never reads it. Pool the server side (PgBouncer).
	 */
	CORE_DATABASE_URL?: string;
	/** Optional replica for stale-tolerant reads; unset reads use the primary. */
	CORE_DATABASE_CACHED_URL?: string;
}

/** The core Postgres connection string: Hyperdrive when bound, else the self-host var. */
export function coreConnectionString(
	env: CoreStoreEnv,
	cached = false,
): string | undefined {
	const bound = cached ? env.CORE_HYPERDRIVE_CACHED : env.CORE_HYPERDRIVE;
	if (bound) return bound.connectionString;
	if (env.CORE_HYPERDRIVE) return undefined;
	return (
		(cached ? env.CORE_DATABASE_CACHED_URL : env.CORE_DATABASE_URL) || undefined
	);
}

type CoreTable = Parameters<typeof getTableName>[0];

/** Select the physical table before building a query. The row/insert contract is unchanged. */
export function coreTable<T extends CoreTable>(db: object, table: T): T {
	return coreStore(db) === "postgres"
		? (postgresTable(getTableName(table)) as T)
		: table;
}

/**
 * A second handle on the same Postgres client. Log-store reads mark the
 * "main" store they read, so it must not be the scope client itself.
 */
export function postgresClientView(db: DbClient): DbClient {
	const view = new Proxy(db, {});
	registerCoreStore(view, "postgres");
	return view;
}

/**
 * The Postgres module once loaded. Vitest runs each `import()` in a Durable
 * Object as that object's I/O and shares it by URL, so resetting the object
 * mid-import left every later core store in the test file waiting for it.
 */
let postgresModule: typeof import("./postgres") | undefined;

export async function createCoreStore(
	env: CoreStoreEnv,
	firstQueryTimingStart?: number,
	connectTimeoutMs?: number,
): Promise<{
	db: DbClient;
	close(): Promise<void>;
	/** Statement count and optional request-relative timings, Postgres only. */
	stats?: CoreStoreStats;
}> {
	if (!env.CORE_STORE || env.CORE_STORE === "d1") {
		const { createDbClient } = await import("../client");
		return {
			// Preserve the D1 factory's first-use failure for a missing binding.
			db: createDbClient(env.DB as D1Database),
			close: async () => {},
		};
	}
	if (env.CORE_STORE !== "postgres") throw new Error("Unknown CORE_STORE");
	const connectionString = coreConnectionString(env);
	if (!connectionString)
		throw new Error(
			"CORE_STORE=postgres requires CORE_HYPERDRIVE or CORE_DATABASE_URL",
		);
	postgresModule ??= await import("./postgres");
	return postgresModule.createPostgresStore(
		connectionString,
		firstQueryTimingStart,
		connectTimeoutMs,
	);
}
