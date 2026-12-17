import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { auditEvents } from "../src/schema/audit-events";
import { LOGS_DB_TABLES } from "../src/schema/logs-db";
import { tableDdl } from "../src/test/schema-ddl";
import { renderLogsDbSchema } from "./logs-db-schema";

const MIGRATIONS_DIR = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"logs-db",
	"migrations",
);

/** Column and index shape of every logs table, as SQLite reports it. */
function shape(sqlite: DatabaseSync) {
	const result: Record<string, { columns: unknown[]; indexes: unknown[] }> = {};
	for (const table of LOGS_DB_TABLES.map(getTableName).sort()) {
		const columns = sqlite
			.prepare(`PRAGMA table_xinfo("${table}")`)
			.all()
			.map((row) => {
				const column = row as Record<string, unknown>;
				return {
					name: column.name,
					type: column.type,
					notnull: column.notnull,
					pk: column.pk,
					hidden: column.hidden,
				};
			});
		const indexes = (
			sqlite.prepare(`PRAGMA index_list("${table}")`).all() as Array<
				Record<string, unknown>
			>
		)
			.filter((index) => index.origin === "c")
			.map((index) => ({
				name: index.name,
				unique: index.unique,
				columns: (
					sqlite.prepare(`PRAGMA index_info("${index.name}")`).all() as Array<
						Record<string, unknown>
					>
				).map((column) => column.name),
			}))
			.sort((a, b) => String(a.name).localeCompare(String(b.name)));
		result[table] = { columns, indexes };
	}
	return result;
}

describe("logs database migrations", () => {
	it("apply in order to the same shape the Drizzle tables render", () => {
		const files = readdirSync(MIGRATIONS_DIR)
			.filter((name) => name.endsWith(".sql"))
			.sort();
		expect(files[0]).toBe("0001_logs_schema.sql");
		const applied = new DatabaseSync(":memory:");
		for (const file of files)
			applied.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
		const rendered = new DatabaseSync(":memory:");
		rendered.exec(renderLogsDbSchema());
		expect(shape(applied)).toEqual(shape(rendered));
	});

	it("changes the default for new call costs while preserving historical rows and rowids", () => {
		const migration = "0036_call_cost_basis_default.sql";
		const db = new DatabaseSync(":memory:");
		for (const file of readdirSync(MIGRATIONS_DIR).sort()) {
			if (file === migration) break;
			db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
		}
		db.exec(`INSERT INTO tedi_call_costs
			(rowid, id, gateway_log_id, gateway_id, snapshot_at, model, estimated_cost_usd)
			VALUES (42, 'old', 'old-log', 'gw', '2026-09-20', 'model', 0.125)`);
		const history = db.prepare("SELECT rowid, * FROM tedi_call_costs").get();
		expect(history).toMatchObject({ rowid: 42, cost_basis: "legacy_estimate" });
		db.exec(readFileSync(path.join(MIGRATIONS_DIR, migration), "utf8"));
		expect(db.prepare("SELECT rowid, * FROM tedi_call_costs").get()).toEqual(
			history,
		);
		db.exec(`INSERT INTO tedi_call_costs
			(id, gateway_log_id, gateway_id, snapshot_at, model)
			VALUES ('new', 'new-log', 'gw', '2026-12-17', 'model')`);
		expect(
			db
				.prepare(
					"SELECT rowid, cost_basis FROM tedi_call_costs WHERE id = 'new'",
				)
				.get(),
		).toEqual({ rowid: 43, cost_basis: "unknown" });
	});

	it("carries no foreign keys, because the parent tables stay in the main database", () => {
		const applied = new DatabaseSync(":memory:");
		for (const file of readdirSync(MIGRATIONS_DIR).sort())
			applied.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
		for (const table of LOGS_DB_TABLES.map(getTableName))
			expect(
				applied.prepare(`PRAGMA foreign_key_list("${table}")`).all(),
			).toEqual([]);
	});

	it("renders audit lookup indexes in logs only", () => {
		const logsDdl = renderLogsDbSchema("audit_events");
		const mainDdl = tableDdl(auditEvents, {
			expressionIndexes: true,
		}).join("\n");
		for (const name of [
			"idx_audit_events_trace_timestamp",
			"idx_audit_events_execution_timestamp",
			"idx_audit_events_org_app_timestamp",
			"idx_audit_events_org_app_ref_timestamp",
			"idx_audit_events_org_actor_timestamp",
		]) {
			expect(logsDdl).toContain(name);
			expect(mainDdl).not.toContain(name);
		}
	});
});
