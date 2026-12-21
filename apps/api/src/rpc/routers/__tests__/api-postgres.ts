import {
	createMigratedPostgres,
	createPostgresSessionStore,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import { SQL, sql } from "drizzle-orm";
import {
	PgDialect,
	type PgInsertValue,
	type PgTable,
} from "drizzle-orm/pg-core";
import { registerCoreStore } from "@tedix/db/core-store/dialect";
import { afterAll, beforeAll, onTestFinished } from "vite-plus/test";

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

/**
 * Mock clients that stand in for the Postgres core store, so code under test
 * builds Postgres SQL. Call at file scope: it opens one server session for the
 * file, which also loads the Postgres table map that `coreTable()` reads.
 */
export function postgresMockStore() {
	let session: Awaited<ReturnType<typeof createPostgresSessionStore>>;
	beforeAll(async () => {
		session = await createPostgresSessionStore(testPostgresUrl());
	});
	afterAll(() => session?.close());
	return {
		register<T extends object>(db: T): T {
			registerCoreStore(db, "postgres");
			return db;
		},
		/** Evaluate a captured run-row metadata expression against the observed row. */
		async evaluateKernelRunMetadataPatch<T extends Record<string, unknown>>(
			patch: T,
			current: Record<string, unknown> = {},
		): Promise<T> {
			if (!(patch.metadata instanceof SQL)) return patch;
			const query = new PgDialect().sqlToQuery(
				sql`select ${patch.metadata} as value from (select ${JSON.stringify(current.metadata ?? null)}::jsonb as metadata, ${current.conversationId ?? null}::text as conversation_id) as ${sql.identifier("kernel_runtime_runs")}`,
			);
			const { rows } = await session.engine.query<{ value: unknown }>(
				query.sql,
				query.params,
			);
			return { ...patch, metadata: rows[0]?.value ?? null };
		},
	};
}
