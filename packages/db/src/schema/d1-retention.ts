/**
 * Retention policy for append-only platform ledgers in the core D1 database.
 *
 * One row per supported table. A table without a row is never touched. The
 * engine (`queries/d1-retention.ts`) knows how to read and delete each
 * supported table safely; this row only says whether and how far it may go:
 *
 * - `off`: do nothing.
 * - `dry_run`: estimate what a real run would archive and free, write the
 *   estimate to `last_report`, change no rows.
 * - `move_to_logs_db`: copy expired rows into the logs database (`LOGS_DB`)
 *   with insert-or-ignore, read them back and compare every column, write the
 *   same gzip NDJSON copy to R2, and only then delete exactly those rows from
 *   the main database. The rows stay readable through the merged readers.
 *   Needs the `LOGS_DB` binding and the archive bucket; without either the
 *   run reports a problem and changes nothing.
 * - `copy_to_logs_db`: verify a platform call-cost copy in LOGS_DB and R2
 *   while retaining the source and its gateway uniqueness constraint.
 *
 * Runs check the oldest page and resume bounded sweeps past pinned or newer
 * rows using the cursor in `last_report`. Initial policies start in `dry_run`;
 * explicit activation migrations or operator updates enable moves only after
 * the logs schema and binding prerequisites are installed. Modes remain policy
 * data, never engine defaults.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const D1_RETENTION_MODES = [
	"off",
	"dry_run",
	"move_to_logs_db",
	"copy_to_logs_db",
] as const;

export type D1RetentionMode = (typeof D1_RETENTION_MODES)[number];

export const d1RetentionPolicies = sqliteTable("d1_retention_policies", {
	/** Physical table name; must be a table the engine supports. */
	tableName: text("table_name").primaryKey(),
	mode: text("mode", { enum: D1_RETENTION_MODES }).notNull().default("off"),
	/** Rows older than this many days are eligible; raised to the table floor. */
	keepDays: integer("keep_days").notNull(),
	/** Upper bound on rows archived or deleted per table per run. */
	maxRowsPerRun: integer("max_rows_per_run").notNull().default(2000),
	lastRunAt: text("last_run_at"),
	/** Last run's report: mode, eligible estimate, bytes, archived/deleted counts. */
	lastReport: text("last_report", { mode: "json" }).$type<
		Record<string, JsonValue>
	>(),
	archivedRowsTotal: integer("archived_rows_total").notNull().default(0),
	deletedRowsTotal: integer("deleted_rows_total").notNull().default(0),
	updatedAt: text("updated_at")
		.notNull()
		.default(sql`(CURRENT_TIMESTAMP)`),
});

export type D1RetentionPolicyRow = typeof d1RetentionPolicies.$inferSelect;
