/**
 * Which database a client opened: the core Postgres store, or a D1 database.
 * Callers check it to refuse the wrong client. It never selects a table or
 * SQL dialect; core queries use `schema-pg/tables` and `./pg-sql`.
 */
export type CoreStore = "d1" | "postgres";
const stores = new WeakMap<object, CoreStore>();
export function registerCoreStore(db: object, store: CoreStore): void {
	stores.set(db, store);
}
export function coreStore(db: object): CoreStore {
	return stores.get(db) ?? "d1";
}
