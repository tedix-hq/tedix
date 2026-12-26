import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import worker from "../selfhost/log-schema/worker.js";

const DIRECTORY = join(import.meta.dir, "../../db/logs-db/migrations");
const shipped = readdirSync(DIRECTORY)
	.sort()
	.map((name) => ({
		name,
		sql: readFileSync(join(DIRECTORY, name), "utf8"),
		sha256: name,
	}));

/** The parts of a D1 binding the Worker uses; a batch is one transaction. */
function d1(sqlite: Database) {
	const prepare = (sql: string, ...values: string[]) => ({
		bind: (...bound: string[]) => prepare(sql, ...bound),
		first: async () => sqlite.query(sql).get(...values),
		all: async () => ({ results: sqlite.query(sql).all(...values) }),
		run: async () => sqlite.run(sql, values),
		apply: () =>
			values.length ? sqlite.run(sql, values) : void sqlite.exec(sql),
	});
	return {
		prepare,
		batch: async (statements: { apply(): void }[]) =>
			sqlite.transaction(() => {
				for (const statement of statements) statement.apply();
			})(),
	};
}

async function run(sqlite: Database, MODE: string, MIGRATIONS = shipped) {
	const log = spyOn(console, "log").mockImplementation(() => {});
	try {
		await worker.test(null, {
			MODE,
			MIGRATIONS,
			DATABASES: ["LOGS_DB"],
			LOGS_DB: d1(sqlite),
		});
		return JSON.parse(log.mock.calls[0]?.[0]);
	} finally {
		log.mockRestore();
	}
}

const dump = (sqlite: Database) =>
	JSON.stringify([
		sqlite.query("SELECT * FROM sqlite_master").all(),
		sqlite.query("SELECT * FROM tedix_logs_migrations").all(),
		sqlite.query("SELECT * FROM log_partition").all(),
	]);

test("installs once, then reports and applies only what is new", async () => {
	const sqlite = new Database(":memory:");
	expect((await run(sqlite, "check")).pending).toBe(shipped.length);
	expect(sqlite.query("SELECT * FROM sqlite_master").all()).toEqual([]);
	expect((await run(sqlite, "install")).applied).toBe(shipped.length);

	const installed = dump(sqlite);
	expect((await run(sqlite, "install")).applied).toBe(0);
	expect((await run(sqlite, "check")).pending).toBe(0);
	expect(dump(sqlite)).toBe(installed);

	const next = {
		name: "9999_next.sql",
		sql: "CREATE TABLE next_table (id TEXT); INSERT INTO missing VALUES (1);",
		sha256: "next",
	};
	expect(await run(sqlite, "check", [...shipped, next])).toMatchObject({
		pending: 1,
		next: next.name,
	});
	// A migration that fails halfway leaves neither tables nor a record.
	expect((await run(sqlite, "install", [...shipped, next])).error).toContain(
		next.name,
	);
	expect(dump(sqlite)).toBe(installed);
});

test("refuses a changed migration and tables with no record", async () => {
	const sqlite = new Database(":memory:");
	await run(sqlite, "install");
	const [first, ...rest] = shipped;
	const changed = [{ ...first!, sha256: "other" }, ...rest];
	expect((await run(sqlite, "check", changed)).error).toContain("has changed");

	const byHand = new Database(":memory:");
	for (const { sql } of shipped) byHand.exec(sql);
	expect((await run(byHand, "install")).error).toContain("set up by hand");
});
