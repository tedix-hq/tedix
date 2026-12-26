/**
 * A session intent Durable Object's own SQLite, driven through
 * `drizzle-orm/durable-sqlite`. Queries live in
 * `queries/durable-sqlite/session-intent.ts`.
 */
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { sessionIntentStoreMigrations } from "./migrations";

export type SessionIntentStoreDb = ReturnType<typeof drizzle>;

/** Open the intent's table. */
export function openSessionIntentStore(
	storage: DurableObjectStorage,
): SessionIntentStoreDb {
	const db = drizzle(storage);
	migrate(db, { migrations: sessionIntentStoreMigrations });
	return db;
}
