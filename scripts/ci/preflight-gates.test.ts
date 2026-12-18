import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";

const root = resolve(import.meta.dir, "../..");
const old = "20260101000000_old";
const latest = "20260103000000_main";

function fixture(
	run: (dir: string, git: (...args: string[]) => string) => void,
) {
	const dir = mkdtempSync(join(tmpdir(), "migration-push-"));
	const git = (...args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: {
				...detachedGitEnv(),
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			},
		});
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	try {
		git("init", "-b", "main");
		git("config", "user.name", "Migration test");
		git("config", "user.email", "migration@example.invalid");
		git("remote", "add", "canonical", "https://github.com/tedix-hq/tedix.git");
		addMigration(dir, latest);
		writeFileSync(
			join(dir, "packages/db/migration-integrity.json"),
			JSON.stringify({
				version: 1,
				migrations: [
					{ name: `${latest}/migration.sql`, sha256: "a".repeat(64) },
				],
			}),
		);
		git("add", ".");
		git("commit", "-m", "base");
		git("update-ref", "refs/remotes/canonical/main", "HEAD");
		run(dir, git);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function addMigration(dir: string, name: string) {
	const path = join(dir, "packages/db/drizzle", name);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "migration.sql"), "SELECT 1;\n");
	writeFileSync(
		join(path, "snapshot.json"),
		'{"id":"stable","prevIds":["parent"]}\n',
	);
}

function check(dir: string, ...args: string[]) {
	return spawnSync(
		process.execPath,
		[join(root, "packages/db/scripts/generate-migration.ts"), ...args],
		{ cwd: dir, encoding: "utf8" },
	);
}

test("two new migrations must both follow canonical main even with a different push base", () =>
	fixture((dir, git) => {
		const base = git("rev-parse", "HEAD");
		for (const name of ["20260104000000_a", "20260105000000_b"])
			addMigration(dir, name);
		git("add", ".");
		git("commit", "-m", "new");
		expect(
			check(dir, "--check-order", "--base", base, "--head", "HEAD").status,
		).toBe(0);
		addMigration(dir, old);
		git("add", ".");
		git("commit", "-m", "older");
		const result = check(
			dir,
			"--check-order",
			"--base",
			"HEAD^",
			"--head",
			"HEAD",
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			`bun run --cwd packages/db migration:restamp ${old}`,
		);
	}));

test("check-order rejects a commit that renames a canonical migration", () =>
	fixture((dir, git) => {
		const base = git("rev-parse", "HEAD");
		rmSync(join(dir, "packages/db/drizzle", latest), {
			recursive: true,
			force: true,
		});
		addMigration(dir, "20260104000000_renamed");
		git("add", ".");
		git("commit", "-m", "rename");
		const result = check(
			dir,
			"--check-order",
			"--base",
			base,
			"--head",
			"HEAD",
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`${latest}/migration.sql`);
		expect(result.stderr).toContain("renamed or removed");
	}));

describe("ops overlay", () => {
	const root = mkdtempSync(join(tmpdir(), "overlay-gate-"));
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const script = resolve(import.meta.dir, "preflight-gates.mjs");
	const sha = "a".repeat(40);
	const path = "apps/example/wrangler.jsonc";
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	git("init", "-q");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.test");
	mkdirSync(join(root, "apps/example"), { recursive: true });
	writeFileSync(join(root, path), "{}\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	git("switch", "-qc", "scratch/unpaired-config");
	writeFileSync(join(root, path), '{"vars":{"NEW_BINDING":"example"}}\n');
	git("add", ".");
	git("commit", "-qm", "deliberate unpaired scratch config");
	const missing = git("rev-parse", "HEAD");
	git(
		"commit",
		"--amend",
		"-qm",
		`paired config\n\nOps-Overlay: ${sha} ${path}`,
	);
	writeFileSync(join(root, path), '{"vars":{"OTHER_BINDING":"example"}}\n');
	git("add", ".");
	git("commit", "-qm", "later config without its own trailer");
	const bin = join(root, "bin");
	mkdirSync(bin);
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
	writeFileSync(join(bin, "git"), `#!/bin/sh\nexec '${realGit}' "$@"\n`);
	chmodSync(join(bin, "git"), 0o755);

	function check(head: string, response?: string) {
		const gh = join(bin, "gh");
		rmSync(gh, { force: true });
		if (response) {
			writeFileSync(gh, `#!/bin/sh\n${response}\n`);
			chmodSync(gh, 0o755);
		}
		return spawnSync(
			process.execPath,
			[script, "--ops-overlay-only", "--base", base, "--head", head],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, PATH: bin, TEDIX_PUSH_TRAIN_RANGES: "[]" },
			},
		);
	}

	test("deliberate config without an overlay trailer is rejected without pushing", () => {
		const result = check(missing);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`${path}: missing Ops-Overlay`);
		expect(git("remote")).toBe("");
		expect(git("branch", "--show-current")).toBe("scratch/unpaired-config");
	});
});

describe("procedure parity infrastructure retry", () => {
	const script = resolve(import.meta.dir, "preflight-gates.mjs");
	const realNode = execFileSync("which", ["node"], {
		encoding: "utf8",
	}).trim();

	function check(apiOutcomes: string[], lintFailure = false) {
		const root = mkdtempSync(join(tmpdir(), "procedure-parity-retry-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: root });
			const bin = join(root, "bin");
			mkdirSync(bin);
			const calls = join(root, "api-calls");
			writeFileSync(calls, "0\n");
			writeFileSync(
				join(bin, "bun"),
				`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("lint:repo") && process.env.PREFLIGHT_FAIL_LINT === "1") {
  console.log("Running repository lint");
  for (let index = 0; index < 14; index++) {
    console.log("ok   scripts/check-" + index + ".ts (0.1s)");
  }
  console.error("\\nFAIL scripts/lint-d1.ts (exit 1, 0.1s)");
  console.error("  unbounded inArray() list: packages/db/src/queries/example.ts:118");
  process.exit(1);
}
if (!args.includes("apps/api")) process.exit(0);
const calls = Number(fs.readFileSync(process.env.PREFLIGHT_API_CALLS, "utf8") || "0") + 1;
fs.writeFileSync(process.env.PREFLIGHT_API_CALLS, String(calls));
const outcomes = JSON.parse(process.env.PREFLIGHT_API_OUTCOMES);
const outcome = outcomes[calls - 1] || "pass";
if (outcome === "timeout") {
  console.log("(fail) API router load");
  console.log("HookTimeoutError: Hook timed out in 120000ms");
  process.exit(1);
}
if (outcome === "assertion") {
  console.log("(fail) API registry assertion");
  console.log("AssertionError: registry mismatch");
  process.exit(1);
}
`,
				{ mode: 0o755 },
			);
			const result = spawnSync(
				process.execPath,
				[
					script,
					"--local-fast",
					"--files",
					"scripts/ci/preflight-profiles.mjs",
				],
				{
					cwd: root,
					encoding: "utf8",
					env: {
						...process.env,
						CI: lintFailure ? "" : "1",
						PATH: `${bin}:${dirname(realNode)}:${process.env.PATH}`,
						TMPDIR: root,
						PREFLIGHT_API_CALLS: calls,
						PREFLIGHT_API_OUTCOMES: JSON.stringify(apiOutcomes),
						PREFLIGHT_FAIL_LINT: lintFailure ? "1" : "0",
						TEDIX_PUSH_TRAIN_RANGES: lintFailure
							? JSON.stringify([
									"--base",
									"a".repeat(40),
									"--head",
									"b".repeat(40),
								])
							: "[]",
					},
				},
			);
			return {
				status: result.status,
				stdout: result.stdout ?? "",
				stderr: result.stderr ?? "",
				apiCalls: existsSync(calls)
					? Number(readFileSync(calls, "utf8") || "0")
					: 0,
			};
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	test("retries one API parity timeout and accepts a passing retry", () => {
		const result = check(["timeout", "pass"]);
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		expect(result.apiCalls).toBe(2);
		expect(result.stderr).toContain("retrying once before refusing");
	});

	test("stops after one retry when the API parity gate times out twice", () => {
		const result = check(["timeout", "timeout", "pass"]);
		expect(result.status).toBe(1);
		expect(result.apiCalls).toBe(2);
		expect(result.stderr).toContain(
			'pre-push-verdict: {"kind":"infrastructure","gate":"procedure parity API registries and MCP scope coverage","timedOut":true}',
		);
	});

	test("does not retry an API parity assertion failure", () => {
		const result = check(["assertion", "pass"]);
		expect(result.status).toBe(1);
		expect(result.apiCalls).toBe(1);
	});

	test("a red train candidate shows the failing lint check and finding first, then stops", () => {
		const result = check(["pass"], true);
		expect(result.status).toBe(1);
		expect(result.apiCalls).toBe(0);
		expect(result.stderr).toMatch(
			/✗ lint:repo \(architecture boundaries\) \([^)]+\)\n    FAIL scripts\/lint-d1\.ts[^\n]*\n      unbounded inArray\(\) list: packages\/db\/src\/queries\/example\.ts:118/,
		);
		expect(result.stderr).not.toContain("ok   scripts/check-");
		expect(result.stderr).toContain("... 14 more lines, full log:");
		expect(result.stderr).toContain(
			'pre-push-timing: {"name":"lint:repo (architecture boundaries)","outcome":"failed","ms":',
		);
		expect(result.stderr).toContain(
			'pre-push-verdict: {"kind":"change","gate":"lint:repo (architecture boundaries)"}',
		);
	}, 60_000);
});
