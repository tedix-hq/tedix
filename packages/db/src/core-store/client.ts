import { getTableName } from "drizzle-orm";
import { createDbClient, type DbClient } from "../client";
import { registerCoreStore } from "./dialect";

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
const pgClients = new WeakSet<object>();
let pgTables: ReadonlyMap<string, CoreTable> | undefined;

export function registerPostgresClient(
	db: object,
	tables: ReadonlyMap<string, CoreTable>,
): void {
	pgTables = tables;
	pgClients.add(db);
	registerCoreStore(db, "postgres");
}

/** Select the physical table before building a query. The row/insert contract is unchanged. */
export function coreTable<T extends CoreTable>(db: object, table: T): T {
	if (!pgClients.has(db)) return table;
	const name = getTableName(table);
	const pg = pgTables?.get(name);
	if (!pg) throw new Error(`Missing Postgres table: ${name}`);
	return pg as unknown as T;
}

/**
 * A second handle on the same Postgres client. Log-store reads mark the
 * "main" store they read, so it must not be the scope client itself.
 */
export function postgresClientView(db: DbClient): DbClient {
	const view = new Proxy(db, {});
	pgClients.add(view);
	registerCoreStore(view, "postgres");
	return view;
}

export interface CoreStoreStats {
	queries: number;
	firstQueryQueuedMs?: number;
	firstStatementDispatchedMs?: number;
	firstQuerySettledMs?: number;
	/** Second connections raced against a slow first connect. */
	connectHedges?: number;
	/** Longest wait of one statement for a connected client (pool or connect). */
	maxDispatchWaitMs?: number;
	/** Longest single statement once sent, and where it read from. */
	slowestStatementMs?: number;
	slowestStatement?: string;
}

export async function createCoreStore(
	env: CoreStoreEnv,
	firstQueryTimingStart?: number,
): Promise<{
	db: DbClient;
	close(): Promise<void>;
	/** Statement count and optional request-relative timings, Postgres only. */
	stats?: CoreStoreStats;
}> {
	if (!env.CORE_STORE || env.CORE_STORE === "d1")
		return {
			// Preserve the D1 factory's first-use failure for a missing binding.
			db: createDbClient(env.DB as D1Database),
			close: async () => {},
		};
	if (env.CORE_STORE !== "postgres") throw new Error("Unknown CORE_STORE");
	const connectionString = coreConnectionString(env);
	if (!connectionString)
		throw new Error(
			"CORE_STORE=postgres requires CORE_HYPERDRIVE or CORE_DATABASE_URL",
		);
	const { createPostgresStore } = await import("./postgres");
	return createPostgresStore(connectionString, firstQueryTimingStart);
}
