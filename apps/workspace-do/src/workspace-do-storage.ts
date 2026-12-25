import type { WorkspaceStorage } from "./runtime";
import { migrateWorkspaceSchema } from "./workspace-schema";

/** Adapt the object's synchronous SQLite and KV, then migrate atomically. */
export function initializeWorkspaceStorage(
	storage: DurableObjectStorage,
	facets?: DurableObjectFacets,
): WorkspaceStorage {
	const store: WorkspaceStorage = {
		exec<T>(sql: string, ...params: unknown[]) {
			return storage.sql
				.exec(sql, ...(params as SqlStorageValue[]))
				.toArray() as T[];
		},
		run(sql: string, ...params: unknown[]) {
			storage.sql.exec(sql, ...(params as SqlStorageValue[]));
		},
		get<T>(key: string) {
			return storage.kv.get<T>(key);
		},
		put<T>(key: string, value: T) {
			storage.kv.put(key, value);
		},
		delete(key: string) {
			storage.kv.delete(key);
		},
		deleteKeysWithPrefix(prefix: string) {
			for (const [key] of storage.kv.list({ prefix })) storage.kv.delete(key);
		},
		listKeys(prefix: string, limit: number) {
			return Array.from(storage.kv.list({ prefix, limit }), ([key]) => key);
		},
		deleteFacet(name: string) {
			try {
				facets?.delete(name);
			} catch {
				// The child store stays; clean-up never stops the object from starting.
			}
		},
	};
	storage.transactionSync(() => migrateWorkspaceSchema(store));
	return store;
}

/** Snapshot keys so awaits between them cannot invalidate the one open kv.list(). */
export function listKvKeys(kv: SyncKvStorage, prefix: string): string[] {
	return Array.from(kv.list({ prefix }), ([key]) => key);
}
