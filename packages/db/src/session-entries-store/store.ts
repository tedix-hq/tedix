/**
 * The tedi session repo's `session_entries` table, driven through
 * `drizzle-orm/durable-sqlite`. Queries live in
 * `queries/durable-sqlite/session-entries.ts`. The tedi runtime object also
 * holds other Drizzle stores; drizzle-orm tracks migrations by name, so they
 * share one `__drizzle_migrations` table.
 */
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { sessionEntriesStoreMigrations } from "./migrations";

export type SessionEntriesDb = ReturnType<typeof drizzle>;
/**
 * The slice of Durable Object storage Drizzle drives. Structural, so callers
 * compiled without Workers types (packages/tedi-session) can name it.
 */
export type SessionEntriesStorage = {
	sql: unknown;
	transactionSync<T>(closure: () => T): T;
};

/** Drizzle client over the object's storage; creates no tables. */
export function openSessionEntriesStore(
	storage: SessionEntriesStorage,
): SessionEntriesDb {
	return drizzle(storage as unknown as Parameters<typeof drizzle>[0]);
}

export function ensureSessionEntriesTables(db: SessionEntriesDb): void {
	migrate(db, { migrations: sessionEntriesStoreMigrations });
}
