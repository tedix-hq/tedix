import { eq, sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { workItemComments } from "../schema-pg/tables/work";
import {
	createIsolatedDatabase,
	migratedTemplate,
	testPostgresUrl,
} from "../test/test-postgres";
import { createCoreStore } from "./client";
import { jsonParameter, jsonRead, jsonWrite } from "./pg-sql";

it("preserves JSON types in bound inserts and nested builder writes", async () => {
	const database = await createIsolatedDatabase(
		testPostgresUrl(),
		await migratedTemplate(),
	);
	const core = await createCoreStore({
		CORE_STORE: "postgres",
		CORE_HYPERDRIVE: { connectionString: database.url },
	});
	const db = core.db;
	try {
		await db.run(
			sql`INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example')`,
		);
		await db.run(
			sql`INSERT INTO work_items (id, org_id, title, admission_spec_revision, created_at) VALUES ('work', 'org', 'Example', 'test-spec', '2026-01-01T00:00:00Z')`,
		);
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
			const [, roots] = await db.batch([
				db.run(sql`INSERT INTO ${workItemComments} (id, metadata, work_item_id, org_id, author_type, body, created_at)
							SELECT ${id}, ${jsonParameter(value)}, 'work', 'org', 'user', 'Example', '2026-01-01T00:00:00Z'`),
				db
					.select({ metadata: workItemComments.metadata })
					.from(workItemComments)
					.where(eq(workItemComments.id, id)),
			]);
			expect(roots[0]?.metadata).toEqual(value);
			const root = await db.get<{ kind: string; absent: boolean }>(
				sql`SELECT jsonb_typeof(${workItemComments.metadata}) AS kind, metadata IS NULL AS absent FROM ${workItemComments} WHERE id = ${id}`,
			);
			expect(root?.absent).toBe(false);
			if (value === null) expect(root?.kind).toBe("null");
			const seed = { seo: { title: "Keep" } };
			const [, written] = await db.batch([
				db
					.update(workItemComments)
					.set({ metadata: jsonParameter(seed) })
					.where(eq(workItemComments.id, id)),
				db
					.update(workItemComments)
					.set({
						metadata: jsonWrite(
							workItemComments.metadata,
							["changed", "nested"],
							value,
						),
					})
					.where(eq(workItemComments.id, id))
					.returning({ metadata: workItemComments.metadata }),
			]);
			expect(written[0]?.metadata).toEqual({
				...seed,
				changed: { nested: value },
			});
		}
		// The same JSON read in SELECT and GROUP BY must compile to one
		// expression; Postgres rejects distinct bind parameters (42803).
		const kind = jsonRead(workItemComments.metadata, ["seo", "title"]);
		const groups = await db
			.select({
				kind: sql<string | null>`${kind}`.as("g_kind"),
				rows: sql<number>`count(*)`.mapWith(Number).as("g_rows"),
			})
			.from(workItemComments)
			.groupBy(kind)
			.orderBy(kind);
		expect(groups).toEqual([{ kind: "Keep", rows: values.length }]);
	} finally {
		try {
			await core.close();
		} finally {
			await database.drop();
		}
	}
}, 30000);
