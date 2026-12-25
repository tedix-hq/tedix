/**
 * Log-store routing. The logs database (`LOGS_DB`) is a second D1 that takes
 * the append-only log tables (see `schema/logs-db.ts`). A request-scoped
 * client registered here reads both stores and writes `mcp.tool.execute`
 * audit rows to the logs store; a client with no registration behaves exactly
 * as before, so a Worker without the binding is unchanged. The binding's
 * presence is the only switch.
 *
 * Logs partitions hold only log tables and are read with Core API builders, so
 * their clients are relation-free: registering them does not evaluate the D1
 * schema that `client.ts` loads.
 */
import type { DbClient } from "./client";
import { coreStore } from "./core-store/client-kind";
import { d1ClientFactory } from "./d1-client-factory";
import { createDbQueryClient, type DbQueryClient } from "./query-client";
import type { LogArchiveSource } from "./utils/log-archive";

export interface LogStores {
	/** The main database, as a plain client (not itself registered). */
	main: DbClient;
	/** Current writer target; numbered bindings are read-only partitions. */
	logs?: DbQueryClient;
	partitions: { binding: string; db: DbQueryClient }[];
	/** Verified-receipt archive sources merged after the database stores. */
	archives?: LogArchiveSource[];
}

const logStores = new WeakMap<object, LogStores>();
const logPartitions = new WeakSet<object>();

/** A client over one SQLite log partition. */
export function createLogPartitionClient(binding: D1Database): DbQueryClient {
	const partition = createDbQueryClient(binding);
	logPartitions.add(partition);
	return partition;
}

/** True for a client that reads one SQLite log partition. */
export function isLogPartition(db: object): boolean {
	return logPartitions.has(db);
}

/**
 * The plain main store for `db`. A registered client keeps its main: on the
 * Postgres core store that is a view of the scope client, while `db.$client`
 * is the pg pool, which a D1 client cannot query.
 */
function mainStore(db: DbClient): DbClient {
	const registered = logStores.get(db)?.main;
	if (registered) return registered;
	if (coreStore(db) === "postgres")
		throw new Error("A Postgres client needs an explicit main log store");
	return d1ClientFactory().createDbClient(db.$client);
}

/**
 * Discover current and historical logs bindings without a fixed partition cap.
 * Configuring a registered client again keeps its main store and archives
 * unless the caller passes new ones.
 */
export function configureLogStore(
	db: DbClient,
	bindings: object,
	archives: readonly LogArchiveSource[] = logStores.get(db)?.archives ?? [],
	main?: DbClient,
): void {
	const seen = new Set<D1Database>();
	const partitions = Object.entries(bindings)
		.filter(([name, value]) => /^LOGS_DB(?:_\d+)?$/.test(name) && value)
		.sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
		.flatMap(([binding, value]: [string, D1Database]) => {
			if (seen.has(value)) return [];
			seen.add(value);
			return [{ binding, db: createLogPartitionClient(value) }];
		});
	if (!partitions.length && !archives.length) return;
	logStores.set(db, {
		main: main ?? mainStore(db),
		logs: partitions.find((partition) => partition.binding === "LOGS_DB")?.db,
		partitions,
		archives: [...archives],
	});
}

/** Attach archive sources to an already-configured (or archive-only) client. */
export function configureLogArchives(
	db: DbClient,
	archives: readonly LogArchiveSource[],
): void {
	const stores = logStores.get(db) ?? {
		main: mainStore(db),
		partitions: [],
	};
	stores.archives = [...archives];
	logStores.set(db, stores);
}

/** The registered stores for `db`, or undefined when there is no logs binding. */
export function getLogStores(db: object): LogStores | undefined {
	return logStores.get(db);
}
