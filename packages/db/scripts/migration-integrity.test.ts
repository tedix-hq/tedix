import { createHash } from "node:crypto";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	rmSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
	parseMigrationIntegrityManifest,
	syncMigrationIntegrity,
	reconcileMigrationIntegrity,
	type MigrationIntegrityEntry,
} from "./migration-integrity";

function entry(name: string, sql: string): MigrationIntegrityEntry {
	return {
		name,
		sha256: createHash("sha256").update(sql).digest("hex"),
	};
}

describe("migration integrity", () => {
	const first = entry("20260801000000_first/migration.sql", "SELECT 1;");
	const second = entry("20260802000000_second/migration.sql", "SELECT 2;");

	it("bootstraps and appends history only in write mode", () => {
		expect(
			reconcileMigrationIntegrity([first], undefined, "write", true),
		).toEqual({
			version: 1,
			migrations: [first],
		});
		expect(() =>
			reconcileMigrationIntegrity([first], undefined, "write"),
		).toThrow("cannot be reconstructed");
		expect(
			reconcileMigrationIntegrity(
				[first, second],
				{ version: 1, migrations: [first] },
				"write",
			),
		).toEqual({ version: 1, migrations: [first, second] });
	});

	it("refuses to record over removed or reordered history", () => {
		const manifest = { version: 1 as const, migrations: [first] };
		expect(() => reconcileMigrationIntegrity([], manifest, "write")).toThrow(
			"removed",
		);
		expect(() =>
			reconcileMigrationIntegrity([second, first], manifest, "write"),
		).toThrow("not append-only");
	});

	it("rejects an unsupported manifest version", () => {
		expect(() =>
			parseMigrationIntegrityManifest(
				JSON.stringify({ version: 2, migrations: [] }),
			),
		).toThrow("version 1");
	});
});

describe("first recording on disk", () => {
	function fixture(
		run: (dir: string, manifestPath: string, migration: string) => void,
	) {
		const root = mkdtempSync(path.join(tmpdir(), "tedix-integrity-"));
		const dir = path.join(root, "drizzle");
		const migration = path.join(dir, "20261006000000_review");
		mkdirSync(migration, { recursive: true });
		writeFileSync(
			path.join(migration, "migration.sql"),
			"CREATE TABLE sample (id text);",
		);
		writeFileSync(path.join(migration, "snapshot.json"), "{}");
		const manifestPath = path.join(root, "migration-integrity.json");
		writeFileSync(manifestPath, JSON.stringify({ version: 1, migrations: [] }));
		try {
			run(dir, manifestPath, migration);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
	it("keeps pending drafts unrecorded, rejects missing/corrupt history and changed recorded bytes", () =>
		fixture((drizzleDir, manifestPath, migration) => {
			const options = { drizzleDir, manifestPath };
			const original = readFileSync(manifestPath, "utf8");
			expect(syncMigrationIntegrity("draft", options).migrations).toEqual([]);
			expect(readFileSync(manifestPath, "utf8")).toBe(original);
			expect(() => syncMigrationIntegrity("check", options)).toThrow(
				"unrecorded",
			);
			writeFileSync(manifestPath, "bad");
			expect(() => syncMigrationIntegrity("draft", options)).toThrow(
				"malformed",
			);
			rmSync(manifestPath);
			expect(() =>
				syncMigrationIntegrity("draft", { ...options, allowBootstrap: true }),
			).toThrow("missing");
			expect(existsSync(manifestPath)).toBe(false);
			writeFileSync(manifestPath, original);
			const recorded = syncMigrationIntegrity("write", options);
			expect(recorded.migrations).toEqual([
				entry(
					"20261006000000_review/migration.sql",
					"CREATE TABLE sample (id text);",
				),
			]);
			writeFileSync(
				path.join(migration, "migration.sql"),
				"CREATE TABLE changed (id text);",
			);
			for (const mode of ["draft", "check", "write"] as const)
				expect(() => syncMigrationIntegrity(mode, options)).toThrow(
					"SQL changed",
				);
		}));
	it("runs the migration safety checks before the first hash", () =>
		fixture((drizzleDir, manifestPath, migration) => {
			const original = readFileSync(manifestPath, "utf8");
			writeFileSync(
				path.join(migration, "migration.sql"),
				"CREATE TABLE sample(id text); DROP TABLE sample;",
			);
			expect(() =>
				syncMigrationIntegrity("write", { drizzleDir, manifestPath }),
			).toThrow("destructive DDL");
			expect(readFileSync(manifestPath, "utf8")).toBe(original);
		}));
	it("requires a snapshot before the first hash", () =>
		fixture((drizzleDir, manifestPath, migration) => {
			rmSync(path.join(migration, "snapshot.json"));
			const original = readFileSync(manifestPath, "utf8");
			expect(() =>
				syncMigrationIntegrity("write", { drizzleDir, manifestPath }),
			).toThrow("missing");
			expect(readFileSync(manifestPath, "utf8")).toBe(original);
		}));
});
