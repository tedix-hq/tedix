import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { getPostgresRelations } from "../schema-pg/relations";
import { drizzle, pgliteRawTextParsers } from "drizzle-orm/pglite";
import { adaptPostgresClient } from "../core-store/postgres-adapter";

interface PGliteFacadeOptions {
	/**
	 * Called once per `db.batch()` or raw `db.run/all/get/values` round trip.
	 * Typed builder reads go through the native driver and are not seen here.
	 */
	onBatch?: (statements: readonly { sql: string; params: unknown[] }[]) => void;
}

/** In-memory only: no connection strings, filesystem database or production bindings. */
export async function createPGliteFacade(options: PGliteFacadeOptions = {}) {
	const engine = new PGlite({ extensions: { pg_trgm } });
	const db = adaptPostgresClient(
		drizzle({ client: engine, relations: getPostgresRelations() }),
		(statements) => {
			options.onBatch?.(statements);
			return engine.transaction(async (transaction) => {
				const results = [];
				for (const statement of statements) {
					const result = await transaction.query(
						statement.sql,
						statement.params,
						{ rowMode: "array", parsers: pgliteRawTextParsers },
					);
					results.push({
						rows: result.rows as unknown[][],
						count: result.affectedRows ?? result.rows.length,
						columns: result.fields.map((field) => field.name),
					});
				}
				return results;
			});
		},
	);
	return { db, engine, close: () => engine.close() };
}

/** A PGlite store with the real Postgres migrations, tables, triggers and indexes applied. */
export async function createMigratedPGlite(options: PGliteFacadeOptions = {}) {
	const fixture = await createPGliteFacade(options);
	for (const migration of readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url).href,
		),
	}))
		for (const ddl of migration.sql) await fixture.engine.exec(ddl);
	return fixture;
}
