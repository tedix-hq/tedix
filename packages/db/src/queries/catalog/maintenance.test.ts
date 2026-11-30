import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import {
	deleteOldCatalogChanges,
	deleteOldCronExecutions,
	deleteOldRuntimeSubmissions,
} from "./maintenance";

function realDb(): { db: DbClient; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE tedi_cron_executions (
			id TEXT PRIMARY KEY NOT NULL,
			created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
		CREATE TABLE app_catalog_changes (
			id TEXT PRIMARY KEY NOT NULL,
			catalog_app_id TEXT NOT NULL,
			change_type TEXT NOT NULL,
			detected_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
		);
	`);
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
}

const NEW = new Date().toISOString(); // within the 90d window

it("keeps unfinished and recently finished submissions with their attempts", async () => {
	const { db, sqlite } = realDb();
	sqlite.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE runtime_submissions (
			id TEXT PRIMARY KEY, status TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE runtime_submission_attempts (
			id TEXT PRIMARY KEY,
			submission_id TEXT NOT NULL REFERENCES runtime_submissions(id) ON DELETE CASCADE
		);
	`);
	const insert = sqlite.prepare(
		"INSERT INTO runtime_submissions VALUES (?, ?, '2020-01-01 00:00:00', ?)",
	);
	for (const status of [
		"admitted",
		"running",
		"reserved",
		"settled",
		"failed",
		"canceled",
	]) {
		insert.run(status, status, "2020-01-01 00:00:00");
	}
	insert.run(
		"recently-finished",
		"settled",
		NEW.replace("T", " ").slice(0, 19),
	);
	sqlite.exec(`
		INSERT INTO runtime_submission_attempts
		SELECT id, id FROM runtime_submissions;
	`);

	expect(await deleteOldRuntimeSubmissions(db, 90)).toBe(3);
	const expected = ["admitted", "recently-finished", "reserved", "running"];
	for (const table of ["runtime_submissions", "runtime_submission_attempts"]) {
		expect(
			sqlite
				.prepare(`SELECT id FROM ${table} ORDER BY id`)
				.all()
				.map((row) => row.id),
		).toEqual(expected);
	}
	sqlite.close();
});

describe("deleteOldCronExecutions (space-format datetime cutoff)", () => {
	// tedi_cron_executions.created_at is left on the CURRENT_TIMESTAMP default
	// (space-format "YYYY-MM-DD HH:MM:SS"), so the retention fn uses a
	// datetime('now', '-N days') SQL cutoff — NOT an ISO string. This proves that
	// path deletes the space-format rows correctly (an ISO cutoff would mis-sort).
	it("deletes only space-format rows older than the datetime() cutoff", async () => {
		const { db, sqlite } = realDb();
		// Old: fixed far-past space-format timestamps.
		sqlite
			.prepare(
				`INSERT INTO tedi_cron_executions (id, created_at) VALUES (?, ?)`,
			)
			.run("old-1", "2020-01-01 00:00:00");
		sqlite
			.prepare(
				`INSERT INTO tedi_cron_executions (id, created_at) VALUES (?, ?)`,
			)
			.run("old-2", "2021-06-15 12:30:00");
		// New: current space-format timestamp (matches the CURRENT_TIMESTAMP default).
		sqlite
			.prepare(
				`INSERT INTO tedi_cron_executions (id, created_at) VALUES ('new-1', datetime('now'))`,
			)
			.run();

		const deleted = await deleteOldCronExecutions(db, 90);
		expect(deleted).toBe(2);

		const survivors = sqlite
			.prepare(`SELECT id FROM tedi_cron_executions ORDER BY id`)
			.all() as Array<{ id: string }>;
		expect(survivors.map((r) => r.id)).toEqual(["new-1"]);
	});
});

it("drains catalog changes across batches and retains rows at and after the ISO cutoff", async () => {
	const { db, sqlite } = realDb();
	const cutoff = Date.parse("2026-05-06T12:00:00.000Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff + 90 * 86_400_000);
	try {
		// A space-format cutoff cannot split ISO timestamps on the same day.
		const insert = sqlite.prepare(
			"INSERT INTO app_catalog_changes (id, catalog_app_id, change_type, detected_at) VALUES (?, 'app1', 'updated', ?)",
		);
		for (const offset of [-5, -4, -3, -2, -1, 0, 1]) {
			insert.run(String(offset), new Date(cutoff + offset).toISOString());
		}

		expect(await deleteOldCatalogChanges(db, 90, 2, 40)).toBe(5);
		expect(
			sqlite
				.prepare("SELECT id FROM app_catalog_changes ORDER BY id")
				.all()
				.map((row) => row.id),
		).toEqual(["0", "1"]);
	} finally {
		clock.mockRestore();
		sqlite.close();
	}
});
