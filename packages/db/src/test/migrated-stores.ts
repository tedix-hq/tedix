import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { PGlite } from "@electric-sql/pglite";
import { createDbClient, type DbClient } from "../client";
import { createD1Facade } from "./d1-facade";
import { createMigratedSqlite } from "./migrated-sqlite";
import { createPGliteFacade } from "./pglite-facade";

export interface MigratedStoreFixture {
	db: DbClient;
	close: () => void | Promise<void>;
	sqlite?: ReturnType<typeof createMigratedSqlite>;
	engine?: PGlite;
}

/** Real migrated D1 and Postgres stores for focused query parity tests. */
export async function createMigratedStore(
	store: "d1" | "postgres",
): Promise<MigratedStoreFixture> {
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		return {
			db: createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 })),
			close: () => {
				if (sqlite.isOpen) sqlite.close();
			},
			sqlite,
		};
	}
	const fixture = await createPGliteFacade();
	for (const migration of readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url),
		),
	})) {
		for (const ddl of migration.sql) await fixture.engine.exec(ddl);
	}
	return {
		db: fixture.db,
		close: fixture.close,
		engine: fixture.engine,
	};
}
