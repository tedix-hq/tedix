import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	DrizzleKitCommandError,
	assertMatchingExitCode,
	parseDrizzleKitResponse,
	requireOk,
	requireNoChanges,
} from "./drizzle-kit-command";
import { finishMigrationGeneration } from "./generate-migration";

describe("Drizzle Kit machine-readable commands", () => {
	const noChanges = parseDrizzleKitResponse(
		'{"status":"no_changes","dialect":"sqlite"}',
	);

	it.each([
		['{"status":"ok","dialect":"sqlite"}', 0],
		['{"status":"no_changes","dialect":"sqlite"}', 0],
		['{"status":"missing_hints","unresolved":[]}', 2],
		['{"status":"error","error":{"code":"check_error","kind":"conflicts"}}', 1],
	])("requires the Drizzle Kit exit code for %s", (payload, exitCode) => {
		const response = parseDrizzleKitResponse(payload);
		expect(() => assertMatchingExitCode(response, exitCode)).not.toThrow();
		expect(() =>
			assertMatchingExitCode(response, exitCode === 0 ? 1 : 0),
		).toThrow(DrizzleKitCommandError);
	});

	it.each(["", "not-json", "{}", '{"status":"future"}'])(
		"fails closed for malformed output %j",
		(payload) => {
			expect(() => parseDrizzleKitResponse(payload)).toThrow(
				DrizzleKitCommandError,
			);
		},
	);

	it("reports explain drift with readable SQL and structured details", () => {
		const response = parseDrizzleKitResponse(
			'{"status":"ok","dialect":"sqlite","statements":["ALTER TABLE users ADD COLUMN handle text;",{"sql":"DROP TABLE work_item_sources;"},{"kind":"recreate_table"}]}',
		);

		expect(() => requireNoChanges(response, "Schema check")).toThrow(
			'Schema check detected 3 pending SQL statement(s).\nALTER TABLE users ADD COLUMN handle text;\nDROP TABLE work_item_sources;\n{"kind":"recreate_table"}',
		);
	});

	it("accepts only the explicit ok migration-history result", () => {
		const ok = parseDrizzleKitResponse('{"status":"ok","dialect":"sqlite"}');
		expect(() => requireOk(ok, "History check")).not.toThrow();
		expect(() => requireOk(noChanges, "History check")).toThrow(
			DrizzleKitCommandError,
		);
	});

	it.each([
		['{"status":"missing_hints","unresolved":[]}', "needs hints"],
		['{"status":"error","error":{"code":"internal_error"}}', "internal_error"],
		['{"status":"ok","dialect":"sqlite"}', "without a migration_path"],
	])(
		"stops generation without syncing integrity for %s",
		(payload, message) => {
			const sync = vi.fn(() => ({ version: 1 as const, migrations: [] }));
			const response = parseDrizzleKitResponse(payload);
			expect(() =>
				finishMigrationGeneration(response, "generate", sync),
			).toThrow(message);
			expect(sync).not.toHaveBeenCalled();
		},
	);
});

describe("installed generator CLI review before recording", () => {
	// Every installed-CLI invocation below is fixture setup, not the verdict:
	// the spawns run once at collection so subprocess wall-clock on a shared
	// machine cannot decide a timed test.
	const review = (() => {
		const dbRoot = path.resolve(
			path.dirname(fileURLToPath(import.meta.url)),
			"..",
		);
		const fixture = mkdtempSync(path.join(tmpdir(), "tedix-generator-review-"));
		const root = path.join(fixture, "packages/db");
		const drizzle = path.join(root, "drizzle");
		const manifestPath = path.join(root, "migration-integrity.json");
		const manifestBytes = () => readFileSync(manifestPath, "utf8");
		const migrationDirs = () =>
			readdirSync(drizzle)
				.filter((name) => name !== "meta")
				.sort();
		const run = (args: string[], expectedStatus = 0) => {
			const result = spawnSync("bun", args, { cwd: root, encoding: "utf8" });
			if (result.error) throw result.error;
			if (result.status !== expectedStatus) {
				throw new Error(
					`bun ${args.join(" ")}: expected exit ${expectedStatus}, got ${result.status}\n${result.stderr}${result.stdout}`,
				);
			}
			return result;
		};
		const generate = (...args: string[]) => run(["review-sqlite.ts", ...args]);
		const baseline = "20000101000000_initial";
		const draft = "20000101000001_review";
		try {
			mkdirSync(path.join(root, "scripts"), { recursive: true });
			for (const name of [
				"oss/git-env.ts",
				"ci/push-range-selection.mjs",
				"lib/remote-d1.ts",
			]) {
				const destination = path.join(fixture, "scripts", name);
				mkdirSync(path.dirname(destination), { recursive: true });
				copyFileSync(path.resolve(dbRoot, "../../scripts", name), destination);
			}
			// Relocate byte-exact owning scripts: their DB_ROOT must point at this fixture,
			// not the product manifest. Dependencies remain the installed pinned packages.
			for (const name of readdirSync(path.join(dbRoot, "scripts")))
				if (name.endsWith(".ts") && !name.endsWith(".test.ts"))
					copyFileSync(
						path.join(dbRoot, "scripts", name),
						path.join(root, "scripts", name),
					);
			symlinkSync(
				path.join(dbRoot, "node_modules"),
				path.join(root, "node_modules"),
				"dir",
			);
			writeFileSync(
				path.join(root, "package.json"),
				JSON.stringify({ type: "module" }),
			);
			writeFileSync(
				path.join(root, "drizzle.config.ts"),
				`import {defineConfig} from "drizzle-kit"; export default defineConfig({dialect:"sqlite",schema:"./schema.ts",out:"./drizzle"});`,
			);
			// This fixture exercises SQLite draft review with the real Drizzle CLI.
			// The full command also generates Postgres artifacts from the product schema.
			writeFileSync(
				path.join(root, "review-sqlite.ts"),
				`import { generateSqliteMigration } from "./scripts/generate-migration";
import { exitForDrizzleKitError } from "./scripts/drizzle-kit-command";
try {
	generateSqliteMigration(process.argv.slice(2));
} catch (error) {
	exitForDrizzleKitError(error);
}
`,
			);
			writeFileSync(
				path.join(root, "schema.ts"),
				`import {sqliteTable,text} from "drizzle-orm/sqlite-core"; export const sample=sqliteTable("sample",{id:text().primaryKey()});`,
			);
			// Seed an actual generated and reviewed prefix before exercising the wrapper.
			run([
				"run",
				"--silent",
				"drizzle-kit",
				"--",
				"generate",
				"--name",
				"initial",
				"--output",
				"json",
			]);
			const [generatedBaseline] = migrationDirs();
			// Distinct fixture-local names replace wall-clock sleeps without changing
			// the generated SQL or snapshot identity chain.
			renameSync(
				path.join(drizzle, generatedBaseline!),
				path.join(drizzle, baseline),
			);
			const baselineSql = `${baseline}/migration.sql`;
			const manifest = JSON.stringify({
				version: 1,
				migrations: [
					{
						name: baselineSql,
						sha256: createHash("sha256")
							.update(readFileSync(path.join(drizzle, baselineSql)))
							.digest("hex"),
					},
				],
			});
			writeFileSync(manifestPath, manifest);
			writeFileSync(
				path.join(root, "schema.ts"),
				`import {sqliteTable,text,integer} from "drizzle-orm/sqlite-core"; export const sample=sqliteTable("sample",{id:text().primaryKey(),count:integer()});`,
			);
			generate("--name", "review");
			const generatedReview = migrationDirs().find((name) =>
				name.endsWith("_review"),
			);
			if (!generatedReview)
				throw new Error("Drizzle did not generate a review draft");
			renameSync(
				path.join(drizzle, generatedReview),
				path.join(drizzle, draft),
			);
			const manifestAfterGenerate = manifestBytes();

			const unchanged = generate().stdout;
			const manifestAfterUnchanged = manifestBytes();
			const unrecorded = run(["review-sqlite.ts", "--check"], 1).stderr;
			run(["scripts/migration-integrity.ts", "--write"]);
			const recorded = manifestBytes();
			generate("--check");

			generate("--custom", "--name", "custom_review");
			const manifestAfterCustom = manifestBytes();
			const dirsAfterCustom = migrationDirs();
			const refusedDirs = ["invalid", null].map((contents) => {
				if (contents === null) rmSync(manifestPath);
				else writeFileSync(manifestPath, contents);
				run(["review-sqlite.ts", "--custom", "--name", "denied"], 1);
				return migrationDirs();
			});
			return {
				manifest,
				manifestAfterGenerate,
				unchanged,
				manifestAfterUnchanged,
				unrecorded,
				recorded,
				baselineSql,
				draftSql: `${draft}/migration.sql`,
				manifestAfterCustom,
				dirsAfterCustom,
				refusedDirs,
			};
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	})();

	it("records a generated draft only on explicit write", () => {
		expect(review.manifestAfterGenerate).toBe(review.manifest);
		expect(review.unchanged).toContain("No Drizzle schema changes");
		expect(review.manifestAfterUnchanged).toBe(review.manifest);
		expect(review.unrecorded).toContain("unrecorded migration(s)");
		expect(
			JSON.parse(review.recorded).migrations.map(
				({ name }: { name: string }) => name,
			),
		).toEqual([review.baselineSql, review.draftSql]);
	});

	it("leaves an explicit custom draft unrecorded", () => {
		expect(review.dirsAfterCustom).toContainEqual(
			expect.stringMatching(/_custom_review$/),
		);
		expect(review.manifestAfterCustom).toBe(review.recorded);
	});

	it("refuses to generate drafts with corrupt or missing history", () => {
		for (const dirs of review.refusedDirs)
			expect(dirs).toEqual(review.dirsAfterCustom);
	});
});
