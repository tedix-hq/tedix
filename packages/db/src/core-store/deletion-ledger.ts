/**
 * The organization deletion ledger: deletion_inventory_sources,
 * workspace_deletion_receipts, organization_storage_deletions,
 * organization_storage_writes, organization_storage_receipts and
 * identity_routing_cache_keys.
 *
 * DELETION_LEDGER_STORE selects its store independently of CORE_STORE, so
 * the ledger moves only after its rows are copied and checked. Every Worker
 * that checks the storage fence (API, tedi-runtime, workspace-do) must use
 * the same value, or a purge fence written to one store is not seen by
 * writers reading the other.
 */
import { registerD1BindingKey } from "../d1-binding-key";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { createCoreStore, type CoreStoreEnv } from "./client";
import { coreStore } from "./dialect";
import { scopedCoreQueryDb } from "./scope";

export interface DeletionLedgerEnv extends CoreStoreEnv {
	/** "d1" (default) or "postgres"; a Worker var, so typed as string and checked here. */
	DELETION_LEDGER_STORE?: string;
}

export function deletionLedgerOnPostgres(env: DeletionLedgerEnv): boolean {
	const store = env.DELETION_LEDGER_STORE;
	if (!store || store === "d1") return false;
	if (store === "postgres") return true;
	throw new Error("Unknown DELETION_LEDGER_STORE");
}

// Fence checks, their KV share and delegated deadlines are cached per ledger
// binding. Postgres clients last one scope, so they share one isolate key.
const POSTGRES_LEDGER = {};

/** Mark a Postgres core client as this isolate's ledger, keeping fence checks across scopes. */
export function postgresDeletionLedger<T extends DbQueryClient>(db: T): T {
	if (coreStore(db) !== "postgres")
		throw new Error("The Postgres deletion ledger needs a Postgres client");
	registerD1BindingKey(db.$client as object, POSTGRES_LEDGER);
	return db;
}

/**
 * Run `fn` with the ledger client. D1 uses the platform binding without a
 * session, which always reads the primary. Postgres
 * reuses the open core scope's client, or opens one for `fn` when there is
 * none (a Durable Object or RPC method outside `withCoreStore`).
 */
export async function withDeletionLedger<T>(
	env: DeletionLedgerEnv,
	fn: (ledger: DbQueryClient) => Promise<T>,
): Promise<T> {
	if (!deletionLedgerOnPostgres(env))
		return fn(createDbQueryClient(env.DB as D1Database));
	const scoped = scopedCoreQueryDb();
	if (scoped && coreStore(scoped) === "postgres")
		return fn(postgresDeletionLedger(scoped));
	const store = await createCoreStore({ ...env, CORE_STORE: "postgres" });
	try {
		return await fn(
			postgresDeletionLedger(store.db as unknown as DbQueryClient),
		);
	} finally {
		await store.close();
	}
}
