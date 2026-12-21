import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComputerEnvironmentController } from "./computer-environment";
import {
	CODE_SEARCH_TEXT_CHARS,
	buildCodeSearchCommand,
	normalizeCodeSearchInput,
	parseCodeSearchOutput,
	type CodeSearchInput,
} from "./computer-code-search";

const values = new Map<string, unknown>();
const store = {
	delete: async (key: string) => values.delete(key),
	get: async <T>(key: string) => values.get(key) as T | undefined,
	put: async <T>(key: string, value: T) => {
		values.set(key, value);
	},
};
let starts = 0;
const readOutput = async () => ({
	ok: true,
	terminal: true,
	exitCode: 0,
	stdout: rgLines,
	stderr: "rg: packages/db/generated.ts: No such file or directory",
});
const actions = {
	open: async () => ({ ok: true, leaseId: "lease-search" }),
	close: async () => ({ ok: true }),
	status: async () => ({
		ok: true,
		readiness: { toolsReady: true, repoReady: true },
		repoSync: { workdir: "/home/tedi/workstation/repo" },
	}),
	files: async () => ({ ok: true }),
	start: async () => {
		starts++;
		return { ok: true };
	},
	read: readOutput,
	wait: readOutput,
	cancel: async () => ({ ok: true, terminal: true, canceled: true }),
};
const record = (value: unknown) => value as Record<string, unknown>;
const longLine = "x".repeat(CODE_SEARCH_TEXT_CHARS + 1_500);
const rgLines = [
	JSON.stringify({
		type: "match",
		data: {
			path: { text: "apps/api/src/a.ts" },
			lines: { text: "const flawed = compute()\n" },
			line_number: 12,
		},
	}),
	JSON.stringify({
		type: "match",
		data: {
			path: { text: "apps/os/src/b.ts" },
			lines: { text: longLine },
			line_number: 40,
		},
	}),
	JSON.stringify({
		type: "match",
		data: {
			path: { text: "apps/os/src/c.ts" },
			lines: { text: "const flawed = compute()\n" },
			line_number: 7,
		},
	}),
	JSON.stringify({
		type: "end",
		data: { path: { text: "apps/api/src/a.ts" }, binary_offset: null },
	}),
	JSON.stringify({
		type: "end",
		data: { path: { text: "packages/db/fixture.bin" }, binary_offset: 42 },
	}),
	JSON.stringify({
		type: "summary",
		data: {
			stats: { matches: 180, matched_lines: 180, searches_with_match: 12 },
		},
	}),
].join("\n");

const computer = new ComputerEnvironmentController(
	store,
	"search-scope",
	actions,
);
await computer.open("repository");

// Counts describe every match; only the match array is truncated. A model that
// fixes two of 180 occurrences must be able to see the other 178 exist.
const first = record(
	await computer.codeSearch({
		pattern: "compute\\(",
		paths: ["apps/api", "apps/os", "apps/api"],
		limit: 2,
	}),
);
assert.equal(starts, 1, "multiple paths must cost one search");
assert.deepEqual(first.paths, ["apps/api", "apps/os"]);
assert.equal(first.totalMatches, 180);
assert.equal(first.filesWithMatches, 12);
assert.equal(first.truncated, true);
assert.deepEqual(
	(first.matches as { file: string; line: number }[]).map(
		(match) => `${match.file}:${match.line}`,
	),
	["apps/api/src/a.ts:12", "apps/os/src/b.ts:40"],
	"the match array respects limit while the counts stay whole",
);
assert.deepEqual(String(first.hint).match(/\d+/g), ["180", "12", "2"]);
const longMatch = (first.matches as { text: string }[])[1]!;
assert.ok(
	longMatch.text.length < longLine.length &&
		longMatch.text.startsWith("x".repeat(CODE_SEARCH_TEXT_CHARS)),
	"each match line is bounded to a preview",
);
const errors = first.errors as { file: string; error: string }[];
assert.equal(errors.length, 2);
assert.equal(
	errors.find(({ file }) => file === "packages/db/generated.ts")?.error,
	"No such file or directory",
);
assert.match(
	errors.find(({ file }) => file === "packages/db/fixture.bin")!.error,
	/binary/i,
);

// Exercise the guaranteed native rg binary, including quotes, paths and totals.
const directory = mkdtempSync(join(tmpdir(), "tedix-code-search-"));
try {
	const file = "one 'quoted'.ts";
	writeFileSync(
		join(directory, file),
		"needle.first\nneedleXother\nneedle.second\n",
	);
	writeFileSync(join(directory, "two.ts"), "NEEDLE:third\n");
	const search = (input: CodeSearchInput) => {
		const normalized = normalizeCodeSearchInput(input);
		const result = spawnSync(
			"bash",
			["-c", buildCodeSearchCommand(normalized)],
			{ cwd: directory, encoding: "utf8" },
		);
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		// Let every match through so the parser cannot mask an unbounded command.
		return parseCodeSearchOutput(result.stdout, result.stderr, Infinity);
	};
	assert.deepEqual(search({ pattern: "needle.", literal: true }), {
		matches: [
			{ file: `./${file}`, line: 1, text: "needle.first" },
			{ file: `./${file}`, line: 3, text: "needle.second" },
		],
		totalMatches: 2,
		filesWithMatches: 1,
		truncated: false,
		errors: [],
	});
	const capped = search({
		pattern: "^needle[.:]",
		ignoreCase: true,
		paths: [file, "two.ts", file],
		limit: 1,
	});
	assert.equal(capped.matches.length, 1);
	// Parallel ripgrep may visit either file first.
	assert.deepEqual(
		capped.matches[0],
		capped.matches[0]!.file === file
			? { file, line: 1, text: "needle.first" }
			: { file: "two.ts", line: 1, text: "NEEDLE:third" },
	);
	assert.equal(capped.totalMatches, 3);
	assert.equal(capped.filesWithMatches, 2);
	assert.equal(capped.truncated, true);
	assert.deepEqual(capped.errors, []);
	assert.deepEqual(search({ pattern: "NEEDLE:third", paths: [file] }), {
		matches: [],
		totalMatches: 0,
		filesWithMatches: 0,
		truncated: false,
		errors: [],
	});
} finally {
	rmSync(directory, { recursive: true, force: true });
}
