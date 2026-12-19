import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createMigratedSqlite } from "../src/test/migrated-sqlite";
import { readMigrationManifest } from "./check-live-migration-ledger";
import { checkMigrations } from "./check-migrations";
import { APPLIED_BASELINE, assertMigrationOrder } from "./migration-history";
import { inspectMigration } from "./migration-sql-hazards";

const directories: string[] = [];

function migrationTree(migrations: Record<string, string>): string {
	const directory = mkdtempSync(path.join(tmpdir(), "tedix-migration-gate-"));
	directories.push(directory);
	for (const [name, sql] of Object.entries(migrations)) {
		const folder = path.join(directory, name);
		mkdirSync(folder);
		writeFileSync(path.join(folder, "migration.sql"), sql);
	}
	return directory;
}

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { force: true, recursive: true });
	}
});

describe("migration ledger order", () => {
	const recorded = ["20260103000000_applied/migration.sql"];
	it("accepts two new migrations strictly after recorded history", () => {
		expect(() =>
			assertMigrationOrder(
				[
					...recorded,
					"20260104000000_a/migration.sql",
					"20260105000000_b/migration.sql",
				],
				recorded,
			),
		).not.toThrow();
	});
	it("rejects a new migration with an already recorded timestamp", () => {
		expect(() =>
			assertMigrationOrder(
				[...recorded, "20260103000000_zzz/migration.sql"],
				recorded,
			),
		).toThrow(/strictly after/);
	});
	it("rejects an out-of-order ledger", () => {
		expect(() =>
			assertMigrationOrder(recorded, [
				...recorded,
				"20260102000000_older/migration.sql",
			]),
		).toThrow(/ledger history/);
	});
	it("uses the ledger to reject an older addition and suggest how to restamp it", () => {
		const directory = migrationTree({
			"20260102000000_older": "SELECT 1;",
			"20260103000000_applied": "SELECT 1;",
		});
		const manifestPath = path.join(directory, "ledger.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				migrations: recorded.map((name) => ({ name })),
			}),
		);
		expect(() => checkMigrations(directory, { manifestPath })).toThrow(
			"bun run --cwd packages/db migration:restamp 20260102000000_older",
		);
	});
});

it("rejects a missing middle snapshot in an otherwise complete chain", () => {
	const migrations = {
		"20260101000000_a": "SELECT 1;",
		"20260102000000_b": "SELECT 1;",
		"20260103000000_c": "SELECT 1;",
	};
	const directory = migrationTree(migrations);
	for (const name of Object.keys(migrations)) {
		writeFileSync(path.join(directory, name, "snapshot.json"), "{}");
	}
	expect(() => checkMigrations(directory)).not.toThrow();
	rmSync(path.join(directory, "20260102000000_b/snapshot.json"));
	expect(() => checkMigrations(directory)).toThrow(
		/missing: 20260102000000_b\/snapshot\.json/,
	);
});

describe("reconstructed behavioral-evaluation snapshots", () => {
	const dbRoot = path.resolve(import.meta.dirname, "..");
	const migrationNames = [
		"20260922185847_tenant-behavioral-evals",
		"20260922190904_tenant-behavioral-evals-cas",
		"20260922192237_tenant-behavioral-evals-fks",
	];
	const tables = [
		"tenant_behavioral_eval_assertion_results",
		"tenant_behavioral_eval_case_runs",
		"tenant_behavioral_eval_definitions",
		"tenant_behavioral_eval_revisions",
		"tenant_behavioral_eval_runs",
	];
	const migrations = readMigrationManifest().migrations;
	const firstTarget = migrations.findIndex(
		({ name }) => name === `${migrationNames[0]}/migration.sql`,
	);
	const lastTarget = migrations.findIndex(
		({ name }) => name === `${migrationNames[2]}/migration.sql`,
	);

	it("matches the SQL state at both missing boundaries and preserves the FK successor", () => {
		expect(
			migrations.slice(firstTarget, lastTarget + 1).map(({ name }) => name),
		).toEqual(migrationNames.map((name) => `${name}/migration.sql`));
		const database = createMigratedSqlite({
			beforeMigration: migrationNames[0],
			foreignKeys: false,
		});
		let previousId = "26a5499c-cbea-43c4-beb6-02894bc89f93";
		try {
			for (const migration of migrations.slice(firstTarget, lastTarget + 1)) {
				const sql = readFileSync(
					path.join(dbRoot, "drizzle", migration.name),
					"utf8",
				);
				database.exec(sql);
				const folder = migration.name.replace(/\/migration\.sql$/, "");
				const snapshot = JSON.parse(
					readFileSync(
						path.join(dbRoot, "drizzle", folder, "snapshot.json"),
						"utf8",
					),
				) as {
					id: string;
					prevIds: string[];
					ddl: Array<{
						entityType: string;
						table?: string;
						name: string;
						type?: string;
						notNull?: boolean;
					}>;
				};
				expect(snapshot.prevIds).toEqual([previousId]);
				previousId = snapshot.id;
				for (const table of tables) {
					const columns = database
						.prepare(`PRAGMA table_info("${table}")`)
						.all() as Array<{ name: string; type: string; notnull: number }>;
					const expectedColumns = snapshot.ddl
						.filter(
							(entry) =>
								entry.entityType === "columns" && entry.table === table,
						)
						.map((entry) => ({
							name: entry.name,
							type: entry.type?.toLowerCase(),
							notNull: entry.notNull,
						}))
						.sort((left, right) => left.name.localeCompare(right.name));
					expect(
						columns
							.map((column) => ({
								name: column.name,
								type: column.type.toLowerCase(),
								notNull: column.notnull === 1,
							}))
							.sort((left, right) => left.name.localeCompare(right.name)),
					).toEqual(expectedColumns);
					const indexes = database
						.prepare(`PRAGMA index_list("${table}")`)
						.all() as Array<{ name: string }>;
					expect(
						indexes
							.map((index) => index.name)
							.filter((name) => !name.startsWith("sqlite_autoindex"))
							.sort(),
					).toEqual(
						snapshot.ddl
							.filter(
								(entry) =>
									entry.entityType === "indexes" && entry.table === table,
							)
							.map((entry) => entry.name)
							.sort(),
					);
					const foreignKeys = database
						.prepare(`PRAGMA foreign_key_list("${table}")`)
						.all() as Array<{ id: number }>;
					expect(new Set(foreignKeys.map((key) => key.id)).size).toBe(
						snapshot.ddl.filter(
							(entry) => entry.entityType === "fks" && entry.table === table,
						).length,
					);
				}
			}
		} finally {
			database.close();
		}
	});
});

describe("D1 migration safety review", () => {
	it("detects table recreation and row deletion", () => {
		const result = inspectMigration(
			"0002_rebuild.sql",
			"CREATE TABLE __new_skill_runs (id TEXT); DELETE FROM skill_runs;",
		);
		expect(result.destructive).toEqual(
			expect.arrayContaining(["table recreation", "row deletion"]),
		);
	});

	function triggerMigration(body: string): string {
		return migrationTree({
			"20260101000000_tables": "CREATE TABLE benchmark_cases (id INTEGER);",
			"20260102000000_guard": `CREATE TRIGGER guard_revision AFTER INSERT ON benchmark_cases BEGIN
	${body}
END;--> statement-breakpoint`,
		});
	}

	it.each([
		[
			"searched",
			"SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'revision CAS failed') END;",
		],
		["simple", "SELECT CASE changes() WHEN 1 THEN 'ok' ELSE 'bad' END;"],
	])(
		"rejects a %s CASE inside a trigger even in applied history",
		(_kind, body) => {
			expect(() =>
				checkMigrations(triggerMigration(body), {
					appliedBaseline: "20260102000000_guard",
				}),
			).toThrow(/D1 remote migration parser incompatibility/);
		},
	);

	it("accepts a trigger with CASE only in a quoted error message", () => {
		const directory = triggerMigration(
			"SELECT RAISE(ABORT, 'CASE expressions are unsupported here') WHERE changes() != 1;",
		);
		expect(() =>
			checkMigrations(directory, { appliedBaseline: null }),
		).not.toThrow();
	});
});

describe("applied baseline", () => {
	const REVIEWED =
		"-- tedix: destructive-reviewed Work-Item: 00000000-0000-4000-8000-000000000000";
	const DROP = "DROP TABLE `parent`;";

	it.each([
		["destructive SQL", DROP, /destructive DDL \(DROP TABLE\) requires/],
		[
			"cascading drop",
			`${REVIEWED}\n${DROP}`,
			/cascade-reviewed Work-Item: <uuid> Table: parent/,
		],
		[
			"foreign-key pragma",
			`${REVIEWED}\nPRAGMA foreign_keys=OFF;`,
			/remove `PRAGMA foreign_keys=OFF`/,
		],
	])("rejects %s only when the migration is pending", (_kind, sql, reason) => {
		const directory = migrationTree({
			"20260101000000_tables": [
				"CREATE TABLE `parent` (`id` text PRIMARY KEY);--> statement-breakpoint",
				"CREATE TABLE `child` (`parent_id` text REFERENCES `parent`(`id`) ON DELETE CASCADE);",
			].join("\n"),
			"20260102000000_change": sql,
		});
		expect(() =>
			checkMigrations(directory, {
				appliedBaseline: "20260101000000_tables",
			}),
		).toThrow(reason);
		expect(() =>
			checkMigrations(directory, { appliedBaseline: "20260102000000_change" }),
		).not.toThrow();
	});

	it("uses a recorded migration as the default baseline", () => {
		expect(readMigrationManifest().migrations).toContainEqual(
			expect.objectContaining({ name: `${APPLIED_BASELINE}/migration.sql` }),
		);
	});
});
