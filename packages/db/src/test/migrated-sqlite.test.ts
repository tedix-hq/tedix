import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedSqlite } from "./migrated-sqlite";

const root = new URL("../../drizzle/", import.meta.url);
const [base, next, last, beforeMigration] = readdirSync(root)
	.filter((name) => /^\d{14}_/.test(name))
	.sort() as [string, string, string, string, ...string[]];

describe("migrated SQLite template", () => {
	it("enforces foreign keys", () => {
		expect(() =>
			createMigratedSqlite().exec(
				"INSERT INTO apps(id, organization_id, name, slug) VALUES('orphan','missing','App','app')",
			),
		).toThrow(/FOREIGN KEY/);
	});

	it("isolates writes from other copies and the template", () => {
		const first = createMigratedSqlite();
		const second = createMigratedSqlite();
		first.exec(
			"INSERT INTO organizations(id,name,slug) VALUES('fixture','Fixture','fixture')",
		);
		for (const sqlite of [second, createMigratedSqlite()])
			expect(
				sqlite.prepare("SELECT id FROM organizations WHERE id='fixture'").all(),
			).toEqual([]);
	});

	it("reuses an unchanged prefix and invalidates changed suffix SQL", () => {
		createMigratedSqlite({ beforeMigration: next }).close();
		const marker = `probe_${Date.now()}`;
		const exec = vi.spyOn(DatabaseSync.prototype, "exec");
		onTestFinished(() => exec.mockRestore());
		for (const value of [1, 2]) {
			const options = {
				beforeMigration,
				transformMigration: (sql: string, name: string) =>
					sql +
					(name === next
						? `CREATE TABLE ${marker}(value INTEGER); INSERT INTO ${marker} VALUES (${value});`
						: name === last
							? `UPDATE ${marker} SET value=value+10;`
							: ""),
			};
			const sqlite = createMigratedSqlite(options);
			expect(sqlite.prepare(`SELECT value FROM ${marker}`).get()).toEqual({
				value: value + 10,
			});
		}
		// Replaying the whole chain per variant is what timed out cold suites.
		expect(exec).not.toHaveBeenCalledWith(
			readFileSync(new URL(`${base}/migration.sql`, root), "utf8"),
		);
	});
});
