import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { getPostgresRelations } from "../schema-pg/relations";
import { drizzle, pgliteRawTextParsers } from "drizzle-orm/pglite";
import { adaptPostgresClient } from "../core-store/postgres";

/** In-memory only: no connection strings, filesystem database or production bindings. */
export async function createPGliteFacade() {
	const engine = new PGlite({ extensions: { pg_trgm } });
	const db = adaptPostgresClient(
		drizzle({ client: engine, relations: getPostgresRelations() }),
		(statements) =>
			engine.transaction(async (transaction) => {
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
			}),
	);
	return { db, engine, close: () => engine.close() };
}
