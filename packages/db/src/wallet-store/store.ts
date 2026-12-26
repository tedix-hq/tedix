/**
 * The organization wallet Durable Object's own SQLite, driven through
 * `drizzle-orm/durable-sqlite`. Queries live in
 * `queries/durable-sqlite/billing-wallet.ts` and
 * `queries/durable-sqlite/billing-wallet-holds.ts`; they are synchronous, so a
 * charge's checks and writes cannot interleave with another request.
 */
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { walletStoreMigrations } from "./migrations";

export type WalletStoreDb = ReturnType<typeof drizzle>;

/** Open the wallet's tables. */
export function openWalletStore(storage: DurableObjectStorage): WalletStoreDb {
	const db = drizzle(storage);
	migrate(db, { migrations: walletStoreMigrations });
	return db;
}
