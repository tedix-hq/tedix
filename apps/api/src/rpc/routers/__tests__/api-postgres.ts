import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import type { SQL } from "drizzle-orm";
import type { PgInsertValue, PgTable } from "drizzle-orm/pg-core";
import { onTestFinished } from "vite-plus/test";

/**
 * One migrated database per test, with foreign keys enabled. Inject `db` into
 * the router context; seed and read through the same Postgres session.
 */
export async function createApiPostgresFixture(
	options: { onQuery?: (query: string, params: unknown[]) => void } = {},
) {
	const store = await createMigratedPostgres(options.onQuery);
	onTestFinished(store.close);
	return {
		...store,
		async seed<T extends PgTable>(table: T, rows: PgInsertValue<T>[]) {
			if (rows.length) await store.pg.insert(table).values(rows);
		},
		async read<T extends PgTable>(
			table: T,
			{ where, orderBy = [] }: { where?: SQL; orderBy?: SQL[] } = {},
		) {
			return store.pg
				.select()
				.from(table)
				.where(where)
				.orderBy(...orderBy);
		},
	};
}
