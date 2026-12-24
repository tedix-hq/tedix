import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { checkMigrations as checkWithBaseline } from "./check-migrations";

/** Fixture chains are judged in full, with no applied history. */
const checkMigrations = (directory: string) =>
	checkWithBaseline(directory, { appliedBaseline: null });

const REVIEWED =
	"-- tedix: destructive-reviewed Work-Item: 00000000-0000-4000-8000-000000000000";

/** A parent with one ON DELETE CASCADE child and one ON DELETE SET NULL child. */
const EMAIL_TABLES_MIGRATION = [
	"CREATE TABLE `tedi_email_threads` (",
	"\t`id` text PRIMARY KEY,",
	"\t`subject` text",
	");--> statement-breakpoint",
	"CREATE TABLE `tedi_email_messages` (",
	"\t`id` text PRIMARY KEY,",
	"\t`thread_id` text NOT NULL,",
	"\tCONSTRAINT `fk_tedi_email_messages_thread_id_tedi_email_threads_id_fk` FOREIGN KEY (`thread_id`) REFERENCES `tedi_email_threads`(`id`) ON DELETE CASCADE",
	");--> statement-breakpoint",
	"CREATE TABLE `tedi_email_events` (",
	"\t`id` text PRIMARY KEY,",
	"\t`thread_id` text,",
	"\tCONSTRAINT `fk_tedi_email_events_thread_id_tedi_email_threads_id_fk` FOREIGN KEY (`thread_id`) REFERENCES `tedi_email_threads`(`id`) ON DELETE SET NULL",
	");",
].join("\n");

/**
 * A standard Drizzle table rebuild of the parent: the `PRAGMA foreign_keys=OFF`
 * header D1 ignores, then CREATE `__new_`, INSERT..SELECT, DROP, RENAME. It
 * carries a `destructive-reviewed` directive, which must not be enough.
 */
const PARENT_REBUILD = [
	REVIEWED,
	"PRAGMA foreign_keys=OFF;--> statement-breakpoint",
	"CREATE TABLE `__new_tedi_email_threads` (",
	"\t`id` text PRIMARY KEY NOT NULL,",
	"\t`subject` text",
	");--> statement-breakpoint",
	"INSERT INTO `__new_tedi_email_threads`(`id`, `subject`) SELECT `id`, `subject` FROM `tedi_email_threads`;--> statement-breakpoint",
	"DROP TABLE `tedi_email_threads`;--> statement-breakpoint",
	"ALTER TABLE `__new_tedi_email_threads` RENAME TO `tedi_email_threads`;--> statement-breakpoint",
	"PRAGMA foreign_keys=ON;",
].join("\n");

const directories: string[] = [];

function chain(...migrations: readonly (readonly [string, string])[]): string {
	const directory = mkdtempSync(path.join(tmpdir(), "tedix-cascade-gate-"));
	directories.push(directory);
	for (const [name, sql] of migrations) {
		mkdirSync(path.join(directory, name), { recursive: true });
		writeFileSync(path.join(directory, name, "migration.sql"), sql);
	}
	return directory;
}

describe("D1 cascade safety", () => {
	afterAll(() => {
		for (const directory of directories) {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects a parent rebuild and names only the child that loses rows", () => {
		const directory = chain(
			["20260101000000_email_tables", EMAIL_TABLES_MIGRATION],
			["20260102000000_rebuild_threads", PARENT_REBUILD],
		);
		// The SET NULL child sorts first, so it would sit between these two lines.
		expect(() => checkMigrations(directory)).toThrow(
			/^20260102000000_rebuild_threads\/migration\.sql: [\s\S]*DROP TABLE `tedi_email_threads` cascades into:\n\s+tedi_email_messages\.thread_id -> tedi_email_threads ON DELETE CASCADE/,
		);
	});

	it("allows dropping a table that no cascade references", () => {
		const directory = chain(
			["20260101000000_email_tables", EMAIL_TABLES_MIGRATION],
			[
				"20260102000000_drop_events",
				`${REVIEWED}\nDROP TABLE \`tedi_email_events\`;`,
			],
		);
		expect(() => checkMigrations(directory)).not.toThrow();
	});

	it("does not let a directive for one table cover a different table", () => {
		const directory = chain(
			["20260101000000_email_tables", EMAIL_TABLES_MIGRATION],
			[
				"20260102000000_drop_threads",
				[
					REVIEWED,
					"-- tedix: cascade-reviewed Work-Item: 00000000-0000-4000-8000-000000000000 Table: some_other_table",
					"DROP TABLE `tedi_email_threads`;",
				].join("\n"),
			],
		);
		expect(() => checkMigrations(directory)).toThrow(
			/tedi_email_messages\.thread_id/,
		);
	});

	it("rejects renaming a parent whose cascade child was added by ALTER TABLE", () => {
		const directory = chain(
			["20260101000000_email_tables", EMAIL_TABLES_MIGRATION],
			[
				"20260102000000_add_cascade",
				"ALTER TABLE `tedi_email_events` ADD `source_thread_id` text REFERENCES `tedi_email_threads`(`id`) ON DELETE CASCADE;",
			],
			[
				"20260103000000_rename_threads",
				`${REVIEWED}\nALTER TABLE \`tedi_email_threads\` RENAME TO \`tedi_email_conversations\`;`,
			],
		);
		expect(() => checkMigrations(directory)).toThrow(
			/table rename `tedi_email_threads` cascades into:\n\s+tedi_email_events\.source_thread_id/,
		);
	});

	it("accepts a reviewed cascade without executing graph-neutral statements", () => {
		// The backfill and index reference tables that never exist; they would
		// abort the replay if they ran, and they cannot alter any cascade verdict.
		const directory = chain(
			["20260101000000_email_tables", EMAIL_TABLES_MIGRATION],
			[
				"20260102000000_drop_threads",
				[
					REVIEWED,
					"-- tedix: cascade-reviewed Work-Item: 00000000-0000-4000-8000-000000000000 Table: tedi_email_threads",
					"INSERT INTO `missing_backfill_source`(`id`) VALUES ('x');--> statement-breakpoint",
					"CREATE INDEX `idx_missing` ON `missing_table`(`id`);--> statement-breakpoint",
					"DROP TABLE `tedi_email_threads`;",
				].join("\n"),
			],
		);
		expect(() => checkMigrations(directory)).not.toThrow();
	});
});
