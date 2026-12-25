/**
 * The organization deletion ledger: deletion_inventory_sources,
 * workspace_deletion_receipts, organization_storage_deletions,
 * organization_storage_writes, organization_storage_receipts and
 * identity_routing_cache_keys.
 *
 * It lives in the core Postgres store. DELETION_LEDGER_STORE used to select
 * it and is no longer read.
 */
import { registerD1BindingKey } from "../d1-binding-key";
import type { DbQueryClient } from "../query-client";
import { createCoreStore, type CoreStoreEnv } from "./client";
import { coreStore } from "./client-kind";
import { scopedCoreQueryDb } from "./scope";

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
 * Run `fn` with the ledger client: the open core scope's client, or one opened
 * for `fn` when there is none (a Durable Object or RPC method outside
 * `withCoreStore`).
 */
export async function withDeletionLedger<T>(
	env: CoreStoreEnv,
	fn: (ledger: DbQueryClient) => Promise<T>,
): Promise<T> {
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
