import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { workItemComments } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "../test/test-postgres";
import { coreTable, createCoreStore } from "./client";
import { jsonParameter, jsonRead, jsonWrite } from "./dialect";

for (const store of ["d1", "postgres"] as const) {
	describe(store, () => {
		it("preserves JSON types in bound inserts and nested builder writes", async () => {
			let db: DbQueryClient;
			let close: () => void | Promise<void>;
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbQueryClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const database = await createIsolatedDatabase(
					testPostgresUrl(),
					await migratedTemplate(),
				);
				const core = await createCoreStore({
					CORE_STORE: "postgres",
					CORE_HYPERDRIVE: { connectionString: database.url },
				});
				db = core.db;
				close = async () => {
					try {
						await core.close();
					} finally {
						await database.drop();
					}
				};
			}
			try {
				await db.run(
					sql`INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example')`,
				);
				await db.run(
					sql`INSERT INTO work_items (id, org_id, title, admission_spec_revision, created_at) VALUES ('work', 'org', 'Example', 'test-spec', '2026-01-01T00:00:00Z')`,
				);
				const table = coreTable(db, workItemComments);
				const values = [
					null,
					'quote"\\; -- $1 雪',
					{ seo: { title: "Keep" } },
					[1, "two", null, { three: true }],
					true,
					false,
					42.5,
				];
				for (const [index, value] of values.entries()) {
					const id = String(index);
					const rootType =
						store === "d1"
							? sql`json_type(${table.metadata})`
							: sql`jsonb_typeof(${table.metadata})`;
					const [, roots] = await db.batch([
						db.run(sql`INSERT INTO ${table} (id, metadata, work_item_id, org_id, author_type, body, created_at)
							SELECT ${id}, ${jsonParameter(db, value)}, 'work', 'org', 'user', 'Example', '2026-01-01T00:00:00Z'`),
						db
							.select({ metadata: table.metadata })
							.from(table)
							.where(eq(table.id, id)),
					]);
					expect(roots[0]?.metadata).toEqual(value);
					const root = await db.get<{ kind: string; absent: number | boolean }>(
						sql`SELECT ${rootType} AS kind, metadata IS NULL AS absent FROM ${table} WHERE id = ${id}`,
					);
					expect(Boolean(root?.absent)).toBe(false);
					if (value === null) expect(root?.kind).toBe("null");
					const seed = { seo: { title: "Keep" } };
					const [, written] = await db.batch([
						db
							.update(table)
							.set({ metadata: jsonParameter(db, seed) })
							.where(eq(table.id, id)),
						db
							.update(table)
							.set({
								metadata: jsonWrite(
									db,
									table.metadata,
									["changed", "nested"],
									value,
								),
							})
							.where(eq(table.id, id))
							.returning({ metadata: table.metadata }),
					]);
					expect(written[0]?.metadata).toEqual({
						...seed,
						changed: { nested: value },
					});
				}
				// The same JSON read in SELECT and GROUP BY must compile to one
				// expression; Postgres rejects distinct bind parameters (42803).
				const kind = jsonRead(db, table.metadata, ["seo", "title"]);
				const groups = await db
					.select({
						kind: sql<string | null>`${kind}`.as("g_kind"),
						rows: sql<number>`count(*)`.mapWith(Number).as("g_rows"),
					})
					.from(table)
					.groupBy(kind)
					.orderBy(kind);
				expect(groups).toEqual([{ kind: "Keep", rows: values.length }]);
			} finally {
				await close();
			}
		}, 30000);
	});
}
