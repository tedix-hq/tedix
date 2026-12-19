import { createDbClient } from "../client";
import { createD1Facade } from "./d1-facade";
import { createMigratedSqlite } from "./migrated-sqlite";
import { createMigratedPostgres } from "./test-postgres";

/**
 * Both migrated stores for explicit D1/Postgres parity. Ordinary core tests
 * use createMigratedPostgres directly.
 */
export async function createMigratedStore(store: "d1" | "postgres") {
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		return {
			store,
			db: createDbClient(createD1Facade(sqlite)),
			close: () => {
				if (sqlite.isOpen) sqlite.close();
			},
			sqlite,
			engine: undefined,
		};
	}
	return { store, sqlite: undefined, ...(await createMigratedPostgres()) };
}

export type MigratedStoreFixture = Awaited<
	ReturnType<typeof createMigratedStore>
>;
