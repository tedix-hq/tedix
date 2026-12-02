import { sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { rootAttemptBudgetAvailable } from "./child-delegation";

it("finds a root's delegated children through the delegation-root index", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	let query = "";
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare: (statement) => {
				query = statement;
			},
		}),
	);
	await db.all(
		sql`SELECT ${rootAttemptBudgetAvailable("org-example", "root-example")} AS available`,
	);
	const params = Array.from(
		{ length: (query.match(/\?/g) ?? []).length },
		() => "org-example",
	);
	const plan = sqlite
		.prepare(`EXPLAIN QUERY PLAN ${query}`)
		.all(...params)
		.map((row) => String(row.detail))
		.join(" | ");
	expect(plan).toContain("idx_work_items_delegation_root");
	expect(plan).not.toMatch(/SCAN delegated\b/);
});
