import { createDbClient, type DbClient } from "../client";
import { createD1Facade } from "./d1-facade";
import { createMigratedSqlite } from "./migrated-sqlite";
import {
	createIsolatedDatabase,
	createPostgresSessionStore,
	migratedTemplate,
	testPostgresUrl,
	type PostgresTestEngine,
} from "./test-postgres";

export interface MigratedStoreFixture {
	db: DbClient;
	close: () => void | Promise<void>;
	sqlite?: ReturnType<typeof createMigratedSqlite>;
	engine?: PostgresTestEngine;
}

/**
 * Real migrated D1 and Postgres stores for focused query parity tests. The
 * Postgres store is a database of its own on a real server, copied from the
 * migrated template, and is dropped on close.
 */
export async function createMigratedStore(
	store: "d1" | "postgres",
): Promise<MigratedStoreFixture> {
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		return {
			db: createDbClient(createD1Facade(sqlite)),
			close: () => {
				if (sqlite.isOpen) sqlite.close();
			},
			sqlite,
		};
	}
	const server = testPostgresUrl();
	const database = await createIsolatedDatabase(
		server,
		await migratedTemplate(server),
	);
	const session = await createPostgresSessionStore(database.url);
	return {
		db: session.db,
		engine: session.engine,
		close: async () => {
			await session.close();
			await database.drop();
		},
	};
}
