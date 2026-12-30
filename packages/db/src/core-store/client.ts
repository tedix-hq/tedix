import type { DbClient } from "../client";
import { registerCoreStore } from "./client-kind";
import type { CoreStoreStats } from "./postgres";

export interface CoreStoreEnv {
	/** Optional deployment marker. Only Postgres is supported. */
	CORE_STORE?: string;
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
 * The Postgres modules once loaded. Vitest runs each `import()` in a Durable
 * Object as that object's I/O and shares it by URL, so resetting the object
 * mid-import left every later core store in the test file waiting for it.
 */
let postgresModule: typeof import("./postgres") | undefined;
let relationsModule: typeof import("../schema-pg/relations") | undefined;

export async function createCoreStore(
	env: CoreStoreEnv,
	firstQueryTimingStart?: number,
	connectTimeoutMs?: number,
	/**
	 * False skips building every core table and its relations, half the CPU of a
	 * first gateway grant check. Such a client has no `db.query.*`.
	 */
	relational = true,
): Promise<{
	db: DbClient;
	preconnect?(): void;
	close(): Promise<void>;
	/** Statement count and optional request-relative timings, Postgres only. */
	stats?: CoreStoreStats;
}> {
	if (env.CORE_STORE !== undefined && env.CORE_STORE !== "postgres")
		throw new Error("Unknown CORE_STORE");
	const connectionString = coreConnectionString(env);
	if (!connectionString)
		throw new Error(
			"CORE_STORE=postgres requires CORE_HYPERDRIVE or CORE_DATABASE_URL",
		);
	const [postgres, relations] = await Promise.all([
		postgresModule ?? import("./postgres"),
		relational
			? (relationsModule ?? import("../schema-pg/relations"))
			: undefined,
	]);
	postgresModule = postgres;
	relationsModule ??= relations;
	return postgres.createPostgresStore(
		connectionString,
		firstQueryTimingStart,
		connectTimeoutMs,
		relations?.getPostgresRelations(),
	);
}
