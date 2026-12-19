import { describe, expect, it } from "vite-plus/test";
import type { AgentRuntimeConformanceHarness } from "./conformance-harness";

export function describeStorageConformance(
	harness: AgentRuntimeConformanceHarness,
	fresh: () => string,
): void {
	describe("storage", () => {
		it("writes and reads rows", async () => {
			const rows = await harness.withRuntime(fresh(), async ({ storage }) => {
				await storage.exec(
					"CREATE TABLE notes (note_id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
				);
				const written = await storage.exec(
					"INSERT INTO notes (body) VALUES (?), (?)",
					["one", "two"],
				);
				expect(written.rowsWritten).toBe(2);
				return storage.query<{ body: string }>(
					"SELECT body FROM notes ORDER BY note_id",
				);
			});
			expect(rows).toEqual([{ body: "one" }, { body: "two" }]);
		});

		it("rolls a failing batch back entirely", async () => {
			const rows = await harness.withRuntime(fresh(), async ({ storage }) => {
				await storage.exec(
					"CREATE TABLE items (item_id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE)",
				);
				await storage.exec("INSERT INTO items (label) VALUES ('kept')");
				await expect(
					storage.batch([
						{ sql: "INSERT INTO items (label) VALUES (?)", params: ["new"] },
						{ sql: "INSERT INTO items (label) VALUES (?)", params: ["kept"] },
					]),
				).rejects.toThrow();
				return storage.query<{ label: string }>(
					"SELECT label FROM items ORDER BY item_id",
				);
			});
			expect(rows).toEqual([{ label: "kept" }]);
		});

		it("applies each migration once, in order, and records it", async () => {
			const id = fresh();
			const migrations = [
				{
					name: "001-notes",
					statements: ["CREATE TABLE notes (note_id INTEGER PRIMARY KEY)"],
				},
				{
					name: "002-notes-body",
					statements: ["ALTER TABLE notes ADD COLUMN body TEXT"],
				},
			];
			const first = await harness.withRuntime(id, ({ storage }) =>
				storage.migrate(migrations),
			);
			expect(first).toEqual(["001-notes", "002-notes-body"]);
			const second = await harness.withRuntime(id, ({ storage }) =>
				storage.migrate([
					...migrations,
					{
						name: "003-tags",
						statements: ["CREATE TABLE tags (tag TEXT PRIMARY KEY)"],
					},
				]),
			);
			expect(second).toEqual(["003-tags"]);
			const applied = await harness.withRuntime(id, ({ storage }) =>
				storage.appliedMigrations(),
			);
			expect(applied).toEqual(["001-notes", "002-notes-body", "003-tags"]);
		});

		it("refuses a migration list with a repeated name", async () => {
			await expect(
				harness.withRuntime(fresh(), ({ storage }) =>
					storage.migrate([
						{ name: "same", statements: [] },
						{ name: "same", statements: [] },
					]),
				),
			).rejects.toThrow(/listed twice/);
		});
	});
}
